//! In-process event bus with a small replay buffer for SSE clients.

use crate::model::HubEvent;
use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::broadcast;

const BROADCAST_CAPACITY: usize = 4096;
const REPLAY_CAPACITY: usize = 512;

#[derive(Debug, Clone)]
pub struct StampedEvent {
    pub seq: u64,
    pub event: HubEvent,
}

/// Fan-out of hub events to every connected browser, with sequence numbers so
/// a reconnecting client can resume from `Last-Event-ID`.
pub struct EventBus {
    tx: broadcast::Sender<StampedEvent>,
    seq: AtomicU64,
    replay: Mutex<VecDeque<StampedEvent>>,
}

impl EventBus {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            tx,
            seq: AtomicU64::new(0),
            replay: Mutex::new(VecDeque::with_capacity(REPLAY_CAPACITY)),
        }
    }

    pub fn publish(&self, event: HubEvent) {
        let seq = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let stamped = StampedEvent { seq, event };
        {
            let mut replay = self.replay.lock().expect("replay buffer poisoned");
            if replay.len() == REPLAY_CAPACITY {
                replay.pop_front();
            }
            replay.push_back(stamped.clone());
        }
        // A send error only means no subscribers are connected.
        let _ = self.tx.send(stamped);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<StampedEvent> {
        self.tx.subscribe()
    }

    /// Events with `seq > last_seq`, oldest first, for SSE resume.
    pub fn replay_after(&self, last_seq: u64) -> Vec<StampedEvent> {
        let replay = self.replay.lock().expect("replay buffer poisoned");
        replay
            .iter()
            .filter(|e| e.seq > last_seq)
            .cloned()
            .collect()
    }
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}
