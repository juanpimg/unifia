use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GoalBody {
    action: String,
    objective: Option<String>,
    max_goal_rounds: Option<u64>,
}

/// Reshape the OpenCode goal into the same fields the UI uses for dsh.
pub(super) fn normalize_opencode_goal(value: Option<Value>) -> Option<Value> {
    let v = value?;
    let status = v["status"].as_str().unwrap_or("active");
    Some(json!({
        "id": v["id"],
        "revision": 0,
        "objective": v["objective"],
        "phase": status,
        "maxGoalRounds": v["maxRounds"],
        "roundsStarted": v["rounds"],
        "createdAt": 0,
        "updatedAt": v["updatedAt"],
        "activation": if status == "active" { "armed" } else { "disarmed" },
    }))
}

pub(super) async fn get_goal(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness == Harness::Opencode {
        let client = state
            .opencode
            .as_ref()
            .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
        let goal = normalize_opencode_goal(client.goal(&id).await?);
        return Ok(Json(json!({ "goal": goal, "live": true })));
    }
    let mut goal = state.dsh.goal(&id).await?;
    let mut live = false;
    let mut detail = None;
    match &state.dsh_web {
        Some(web) => match web.get(&id).await {
            Ok(view) => {
                live = true;
                goal = view;
            }
            Err(err) => detail = Some(format!("{err:#}")),
        },
        None => detail = Some("dsh web is not running; the goal is read-only".to_string()),
    }
    Ok(Json(
        json!({ "goal": goal, "live": live, "detail": detail }),
    ))
}

pub(super) async fn set_goal(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
    Json(body): Json<GoalBody>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    let objective = body
        .objective
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    if harness == Harness::Opencode {
        let client = state
            .opencode
            .as_ref()
            .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
        let text = match body.action.as_str() {
            "create" | "edit" => objective
                .ok_or_else(|| AppError::bad_request("objective is required"))?
                .to_string(),
            "pause" => "pause".to_string(),
            "resume" => "resume".to_string(),
            "clear" => "clear".to_string(),
            "complete" => {
                return Err(AppError::bad_request(
                    "OpenCode completes goals automatically when the reviewer decides",
                ));
            }
            other => {
                return Err(AppError::bad_request(format!(
                    "unknown goal action '{other}'"
                )));
            }
        };
        client.goal_command(&id, &text).await?;
        // The command applies asynchronously; poll briefly for the new state.
        let mut goal = None;
        for _ in 0..12 {
            tokio::time::sleep(Duration::from_millis(150)).await;
            goal = normalize_opencode_goal(client.goal(&id).await?);
            let settled = match body.action.as_str() {
                "create" | "edit" => goal
                    .as_ref()
                    .map(|g| g["objective"].as_str() == objective)
                    .unwrap_or(false),
                "pause" => goal
                    .as_ref()
                    .map(|g| g["phase"] == "paused")
                    .unwrap_or(false),
                "resume" => goal
                    .as_ref()
                    .map(|g| g["phase"] == "active")
                    .unwrap_or(false),
                "clear" => goal.is_none(),
                _ => true,
            };
            if settled {
                break;
            }
        }
        return Ok(Json(json!({ "goal": goal, "live": true })));
    }
    let web = state
        .dsh_web
        .as_ref()
        .ok_or_else(|| AppError::unavailable("dsh web is not running; start it to change goals"))?;
    match body.action.as_str() {
        "create" => {
            let objective =
                objective.ok_or_else(|| AppError::bad_request("objective is required"))?;
            web.create(&id, objective, body.max_goal_rounds).await?
        }
        "edit" => {
            let objective =
                objective.ok_or_else(|| AppError::bad_request("objective is required"))?;
            web.edit(&id, objective).await?
        }
        "pause" | "resume" | "complete" | "clear" => web.transition(&id, &body.action).await?,
        other => {
            return Err(AppError::bad_request(format!(
                "unknown goal action '{other}'"
            )));
        }
    }
    let goal = web.get(&id).await.ok().flatten();
    Ok(Json(json!({ "goal": goal, "live": true })))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ModelBody {
    id: String,
    provider: String,
    variant: Option<String>,
    effort: Option<String>,
}

/// Where the last dsh model catalog is kept between dsh web restarts.
fn dsh_catalog_path() -> Option<std::path::PathBuf> {
    let base = std::env::var_os("XDG_STATE_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join(".local/state"))
        })?;
    Some(base.join("unifia/dsh-models.json"))
}

fn save_dsh_catalog(value: &Value) {
    let Some(path) = dsh_catalog_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_vec(value) {
        let _ = std::fs::write(path, text);
    }
}

fn load_dsh_catalog() -> Option<Value> {
    let bytes = std::fs::read(dsh_catalog_path()?).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn selection(provider: &Value, model: &Value) -> Option<ModelSelection> {
    let provider = provider.as_str()?;
    let id = model.as_str()?;
    Some(ModelSelection {
        id: id.to_string(),
        provider: provider.to_string(),
        name: None,
        effort: None,
        efforts: Vec::new(),
        context_limit: None,
    })
}

pub(super) async fn list_models(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness == Harness::Opencode {
        let client = state
            .opencode
            .as_ref()
            .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
        let catalog = client.models().await?;
        let default = client.default_model().await.unwrap_or(Value::Null);
        let mut current = client.session_model(&id).await.unwrap_or(Value::Null);
        if current.is_null() {
            // Sessions that never picked a model follow the deployment default.
            current = default.clone();
        }
        let models: Vec<ModelOption> = catalog
            .iter()
            .filter_map(|m| {
                Some(ModelOption {
                    id: m["id"].as_str()?.to_string(),
                    provider: m["providerID"].as_str()?.to_string(),
                    name: m["name"]
                        .as_str()
                        .or_else(|| m["modelID"].as_str())
                        .unwrap_or("model")
                        .to_string(),
                    provider_name: None,
                    context_limit: m["limit"]["context"].as_u64(),
                    efforts: m["variants"]
                        .as_array()
                        .map(|variants| {
                            variants
                                .iter()
                                .filter_map(|v| v["id"].as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                })
            })
            .collect();
        let current = if current.is_null() {
            None
        } else {
            let model_id = current["id"].as_str().unwrap_or_default();
            let provider = current["providerID"].as_str().unwrap_or_default();
            let option = models
                .iter()
                .find(|m| m.id == model_id && m.provider == provider);
            Some(ModelSelection {
                id: model_id.to_string(),
                provider: provider.to_string(),
                name: option.map(|m| m.name.clone()),
                effort: current["variant"].as_str().map(str::to_string),
                efforts: option.map(|m| m.efforts.clone()).unwrap_or_default(),
                context_limit: option.and_then(|m| m.context_limit),
            })
        };
        let catalog = ModelCatalog {
            current,
            default: if default.is_null() {
                None
            } else {
                let model_id = default["id"].as_str().unwrap_or_default();
                let provider = default["providerID"].as_str().unwrap_or_default();
                Some(ModelSelection {
                    id: model_id.to_string(),
                    provider: provider.to_string(),
                    name: models
                        .iter()
                        .find(|m| m.id == model_id && m.provider == provider)
                        .map(|m| m.name.clone()),
                    effort: None,
                    efforts: Vec::new(),
                    context_limit: models
                        .iter()
                        .find(|m| m.id == model_id && m.provider == provider)
                        .and_then(|m| m.context_limit),
                })
            },
            models,
            live: true,
            detail: None,
        };
        return Ok(Json(json!(catalog)));
    }

    let meta = state.dsh.meta(&id).await?;
    let current = meta.model.as_ref().map(|m| ModelSelection {
        id: m["model"].as_str().unwrap_or_default().to_string(),
        provider: m["provider"].as_str().unwrap_or_default().to_string(),
        name: None,
        effort: m["reasoningEffort"].as_str().map(str::to_string),
        efforts: Vec::new(),
        context_limit: None,
    });
    let mut catalog = ModelCatalog {
        current,
        default: None,
        models: Vec::new(),
        live: false,
        detail: None,
    };
    // The catalog comes from dsh web, which the hub may stop to release its
    // session locks: keep the last known one on disk and serve it then.
    let (value, live) = match &state.dsh_web {
        Some(web) => match web.model_catalog().await {
            Ok(value) => {
                save_dsh_catalog(&value);
                (Some(value), true)
            }
            Err(err) => {
                catalog.detail = Some(format!("{err:#}"));
                (load_dsh_catalog(), false)
            }
        },
        None => (load_dsh_catalog(), false),
    };
    match value {
        Some(value) => {
            catalog.live = live;
            catalog.default = selection(&value["default"]["provider"], &value["default"]["model"]);
            for group in value["groups"].as_array().into_iter().flatten() {
                let provider = group["id"].as_str().unwrap_or_default().to_string();
                let provider_name = group["name"].as_str().map(str::to_string);
                for model in group["models"].as_array().into_iter().flatten() {
                    catalog.models.push(ModelOption {
                        context_limit: None,
                        id: model["id"].as_str().unwrap_or_default().to_string(),
                        provider: provider.clone(),
                        name: model["name"].as_str().unwrap_or_default().to_string(),
                        provider_name: provider_name.clone(),
                        efforts: model["reasoning"]["efforts"]
                            .as_array()
                            .map(|efforts| {
                                efforts
                                    .iter()
                                    .filter_map(|e| e["id"].as_str().map(str::to_string))
                                    .collect()
                            })
                            .unwrap_or_default(),
                    });
                }
            }
        }
        None => {
            if catalog.detail.is_none() {
                catalog.detail =
                    Some("dsh web is not running and no model catalog is cached".to_string());
            }
        }
    }
    // A new dsh session has no model in its log yet: show the stored choice
    // (or the live default) so the pill stays usable instead of disappearing.
    if catalog.current.is_none() {
        let chosen = state
            .dsh_models
            .lock()
            .expect("dsh models poisoned")
            .get(&id)
            .cloned();
        catalog.current = chosen
            .and_then(|m| {
                Some(ModelSelection {
                    id: m["model"].as_str()?.to_string(),
                    provider: m["provider"].as_str()?.to_string(),
                    name: None,
                    effort: m["reasoningEffort"].as_str().map(str::to_string),
                    efforts: Vec::new(),
                    context_limit: None,
                })
            })
            .or_else(|| catalog.default.clone());
    }
    // Resolve display name and efforts of the current model from the catalog.
    if let Some(current) = catalog.current.as_mut()
        && let Some(option) = catalog
            .models
            .iter()
            .find(|m| m.id == current.id && m.provider == current.provider)
    {
        current.efforts = option.efforts.clone();
        if current.name.is_none() {
            current.name = Some(option.name.clone());
        }
    }
    Ok(Json(json!(catalog)))
}

pub(super) async fn switch_model(
    State(state): State<Arc<AppState>>,
    Path((harness, id)): Path<(String, String)>,
    Json(body): Json<ModelBody>,
) -> Result<Json<Value>, AppError> {
    let harness = Harness::parse(&harness)
        .ok_or_else(|| AppError::bad_request(format!("unknown harness '{harness}'")))?;
    if harness == Harness::Opencode {
        let client = state
            .opencode
            .as_ref()
            .ok_or_else(|| AppError::unavailable("OpenCode is not available"))?;
        let mut model = json!({ "id": body.id, "providerID": body.provider });
        if let Some(variant) = body.variant {
            model["variant"] = json!(variant);
        }
        client.set_model(&id, model).await?;
        return Ok(Json(json!({ "ok": true })));
    }
    // Remember the choice for the next headless run (dsh has no --model flag;
    // the runner writes it into the per-run patch). Drafts only live here.
    state
        .dsh_models
        .lock()
        .expect("dsh models poisoned")
        .insert(
            id.clone(),
            json!({
                "provider": body.provider,
                "model": body.id,
                "reasoningEffort": body.effort,
            }),
        );
    // Also tell the live dsh host when it knows the session, so its UI agrees.
    let mut live = false;
    if let Some(web) = state.dsh_web.as_ref() {
        live = web
            .select_model(&id, &body.provider, &body.id, body.effort.as_deref())
            .await
            .is_ok();
    }
    Ok(Json(json!({ "ok": true, "live": live })))
}
