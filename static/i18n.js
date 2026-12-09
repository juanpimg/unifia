/*
 * Unifia translations (English / Spanish).
 * Pure dictionary used by the app (window.UnifiaI18n) and the Node tests
 * (module.exports). Missing keys fall back to English, then to the key.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.UnifiaI18n = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DICTIONARIES = {
    en: {
      'lang.label': 'Language',
      'attach.label': 'Attach files',
      'notify.label': 'Notifications',
      'menu.rename': 'Rename',
      'menu.archive': 'Archive',
      'menu.delete': 'Delete',
      'messages.loadEarlier': 'Load earlier messages',
      'empty.text': 'Your local hub for OpenCode and dsh sessions.',
      'empty.action': 'New session',
      'status.working': 'Working',
      'permission.title': 'Permission requested',
      'permission.reject': 'Reject',
      'permission.always': 'Always',
      'permission.allow': 'Allow',
      'form.title': 'The agent needs an answer',
      'form.later': 'Later',
      'form.send': 'Send answer',
      'dock.subagents': 'Subagents',
      'dock.goal': 'Goal',
      'dock.todos': 'Todos',
      'dock.model': 'Model',
      'dock.effort': 'Effort',
      'dock.effortTitle': 'Reasoning effort',
      'dock.todo': 'Todo',
      'goal.pause': 'Pause',
      'goal.resume': 'Resume',
      'goal.done': 'Done',
      'goal.edit': 'Edit',
      'goal.clear': 'Clear',
      'target.label': 'Target',
      'target.harness': 'Harness',
      'target.project': 'Project',
      'composer.commands': 'Commands',
      'drawer.recents': 'Recents',
      'drawer.projects': 'Projects',
      'drawer.sessions': 'Sessions',
      'chips.all': 'All',
      'search.sessions': 'Search sessions',
      'search.conversation': 'Search this conversation',
      'search.conversationBtn': 'Search conversation',
      'search.prev': 'Previous match',
      'search.next': 'Next match',
      'search.close': 'Close search',
      'search.refresh': 'Refresh sessions',
      'drawer.views': 'Session views',
      'drawer.editRecents': 'Edit recents',
      'drawer.filter': 'Filter sessions by harness',
      'new.title': 'New session',
      'new.harness': 'Harness',
      'new.project': 'Project',
      'new.titleLabel': 'Title',
      'new.optional': 'optional',
      'new.cancel': 'Cancel',
      'new.create': 'Create session',
      'goal.dialogTitle': 'Goal',
      'goal.objective': 'Objective',
      'goal.maxRounds': 'Max rounds',
      'goal.cancel': 'Cancel',
      'goal.save': 'Save goal',
      'model.title': 'Model',
      'processes.title': 'Harness processes',
      'processes.hint': 'Stop the UIs you are not using to free memory. The OpenCode server Unifia talks to stays protected.',
      'processes.machines': 'Machines',
      'processes.addMachine': 'Add machine',
      'processes.sectionProcesses': 'Processes',
      'processes.refresh': 'Refresh',
      'nojs': 'Unifia needs JavaScript to run. Enable it and reload.',
      'session.titleLabel': 'Session title',
      'session.renamed': 'Session renamed',
      'session.archived': 'Session archived',
      'session.deleted': 'Session deleted',
      'session.deleteConfirm': 'Delete "{title}"?',
      'machines.none': 'No other machines yet.',
      'machines.added': 'Machine added',
      'machines.removed': '{name} removed',
      'machines.urlFirst': 'Write the machine URL first.',
      'machines.name': 'Machine name',
      'machines.url': 'Machine URL',
      'machines.token': 'Node token',
      'pull.refresh': 'Pull to refresh',
      'pull.release': 'Release to refresh',
      'pull.refreshing': 'Refreshing…',
    },
    es: {
      'lang.label': 'Idioma',
      'attach.label': 'Adjuntar archivos',
      'notify.label': 'Notificaciones',
      'menu.rename': 'Renombrar',
      'menu.archive': 'Archivar',
      'menu.delete': 'Eliminar',
      'messages.loadEarlier': 'Cargar mensajes anteriores',
      'empty.text': 'Tu hub local para sesiones de OpenCode y dsh.',
      'empty.action': 'Nueva sesión',
      'status.working': 'Trabajando',
      'permission.title': 'Permiso solicitado',
      'permission.reject': 'Rechazar',
      'permission.always': 'Siempre',
      'permission.allow': 'Permitir',
      'form.title': 'El agente necesita una respuesta',
      'form.later': 'Más tarde',
      'form.send': 'Enviar respuesta',
      'dock.subagents': 'Subagentes',
      'dock.goal': 'Objetivo',
      'dock.todos': 'Tareas',
      'dock.model': 'Modelo',
      'dock.effort': 'Esfuerzo',
      'dock.effortTitle': 'Esfuerzo de razonamiento',
      'dock.todo': 'Tarea',
      'goal.pause': 'Pausar',
      'goal.resume': 'Reanudar',
      'goal.done': 'Hecho',
      'goal.edit': 'Editar',
      'goal.clear': 'Borrar',
      'target.label': 'Destino',
      'target.harness': 'Harness',
      'target.project': 'Proyecto',
      'composer.commands': 'Comandos',
      'drawer.recents': 'Recientes',
      'drawer.projects': 'Proyectos',
      'drawer.sessions': 'Sesiones',
      'chips.all': 'Todas',
      'search.sessions': 'Buscar sesiones',
      'search.conversation': 'Buscar en la conversación',
      'search.conversationBtn': 'Buscar en la conversación',
      'search.prev': 'Coincidencia anterior',
      'search.next': 'Coincidencia siguiente',
      'search.close': 'Cerrar búsqueda',
      'search.refresh': 'Actualizar sesiones',
      'drawer.views': 'Vistas de sesiones',
      'drawer.editRecents': 'Editar recientes',
      'drawer.filter': 'Filtrar sesiones por harness',
      'new.title': 'Nueva sesión',
      'new.harness': 'Harness',
      'new.project': 'Proyecto',
      'new.titleLabel': 'Título',
      'new.optional': 'opcional',
      'new.cancel': 'Cancelar',
      'new.create': 'Crear sesión',
      'goal.dialogTitle': 'Objetivo',
      'goal.objective': 'Objetivo',
      'goal.maxRounds': 'Rondas máximas',
      'goal.cancel': 'Cancelar',
      'goal.save': 'Guardar objetivo',
      'model.title': 'Modelo',
      'processes.title': 'Procesos de los harness',
      'processes.hint': 'Para las UIs que no uses para liberar memoria. El servidor OpenCode al que habla Unifia queda protegido.',
      'processes.machines': 'Máquinas',
      'processes.addMachine': 'Añadir máquina',
      'processes.sectionProcesses': 'Procesos',
      'processes.refresh': 'Actualizar',
      'nojs': 'Unifia necesita JavaScript. Actívalo y recarga.',
      'session.titleLabel': 'Título de la sesión',
      'session.renamed': 'Sesión renombrada',
      'session.archived': 'Sesión archivada',
      'session.deleted': 'Sesión eliminada',
      'session.deleteConfirm': '¿Eliminar "{title}"?',
      'machines.none': 'Aún no hay otras máquinas.',
      'machines.added': 'Máquina añadida',
      'machines.removed': '{name} eliminada',
      'machines.urlFirst': 'Escribe primero la URL de la máquina.',
      'machines.name': 'Nombre de la máquina',
      'machines.url': 'URL de la máquina',
      'machines.token': 'Token del nodo',
      'pull.refresh': 'Tira para actualizar',
      'pull.release': 'Suelta para actualizar',
      'pull.refreshing': 'Actualizando…',
    },
  };

  function normalize(lang) {
    return String(lang || '').toLowerCase().startsWith('es') ? 'es' : 'en';
  }

  /** Stored choice wins; otherwise follow the browser language. */
  function detectLang(stored, navigatorLanguage) {
    if (stored && DICTIONARIES[stored]) return stored;
    return normalize(navigatorLanguage);
  }

  function translate(lang, key, vars) {
    const dict = DICTIONARIES[normalize(lang)];
    let text = dict[key] ?? DICTIONARIES.en[key] ?? key;
    if (vars) {
      for (const [name, value] of Object.entries(vars)) {
        text = text.split(`{${name}}`).join(String(value));
      }
    }
    return text;
  }

  return { DICTIONARIES, normalize, detectLang, translate };
});
