//! Everything that can be reported about one conversation. Times are Unix
//! milliseconds; the time a report arrived is given next to it.

use serde_json::Value;

/// How a CLI tells when a reply begins and ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SeatCli {
    /// Claude Code, with any model behind it (claude-codex included).
    Claude,
    Codex,
    Grok,
}

/// A CLI process. A restarted CLI is another process even with the same number.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliProcess {
    pub id: String,
    pub started_at: i64,
}

/// One call of the hook script.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SeatHook {
    /// The CLI's own name of the hook, such as `PreToolUse`.
    pub event: String,
    /// When the script ran. It can be much earlier than the arrival.
    pub fired_at: Option<i64>,
    /// The subagent that ran it; `None` for the conversation itself.
    pub agent_id: Option<String>,
    pub tool_name: Option<String>,
    pub tool_use_id: Option<String>,
    /// Links a permission request, which has no tool id, to its `PreToolUse`.
    pub tool_key: Option<String>,
    pub notification_type: Option<String>,
    pub reason: Option<String>,
    /// The kinds of the work still running, from `Stop`. `None` when the list was missing.
    pub background_tasks: Option<Vec<String>>,
    /// When the next of its cron jobs runs, from `Stop`: `Some(None)` for never,
    /// `None` when the list was missing. A wakeup need not be among them.
    pub resume_at: Option<Option<i64>>,
    /// Each listed job's id and next run. Earlier helpers sent only `resume_at`.
    pub cron_runs: Option<Vec<(String, i64)>>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SeatEvent {
    /// The tab shows this conversation now. Another id starts from nothing.
    Conversation(String),
    /// A line that was added to the conversation's own record, as it is.
    Record(Value),
    Hook(SeatHook),
    /// The CLI's status file. The status is empty while the file cannot be read.
    StatusFile {
        status: String,
        waiting_for: Option<String>,
        process: Option<CliProcess>,
    },
    /// The CLI's process, or `None` when it ended. `last_seen` is when the earlier
    /// one was last known to run, if this app went away together with it.
    Process {
        process: Option<CliProcess>,
        last_seen: Option<i64>,
    },
    /// Whether an approval prompt is on the terminal's screen.
    Screen { approval: bool },
    /// An input question on the screen, distinct from permission to run a tool.
    ScreenInput,
    /// A line of a subagent's own record (Codex). `ended` marks the last one.
    Child { id: String, ended: bool },
    /// The subagent's record shows a tool result or the end of its reply, written
    /// at `at` on the clock of the seats: whatever it asked before is answered (Codex).
    ChildAnswered { id: String, at: i64 },
    Opened,
    Done(bool),
    /// Another conversation asked for this one and the user has not written to it.
    AskedByAnother(bool),
    /// How many tabs this conversation asked for are still running.
    RunningChildTabs(u32),
    /// When the conversation is going to continue by itself, as its record tells.
    ResumeAt(Option<i64>),
    /// When a cron job that runs once is due, as the record tells (Claude Code). The
    /// list that comes with `Stop` is newer and counts instead.
    OnceAt(Option<i64>),
    /// Only the account that hit the limit can use the recorded reset time.
    UsageAccountChanged { switched: bool },
    /// The usage limit is lifted or another account can go on.
    UsageAvailable,
    /// Usage fell on the same account. An automatic restart may still be pending.
    UsageDecreased,
}

/// How long the running reply has waited for the user, all questions together.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Waited {
    since: Option<i64>,
    total: i64,
}

impl Waited {
    /// `asked` is when the oldest question still open was asked.
    pub fn follow(&mut self, now: i64, asked: Option<i64>) {
        match (self.since, asked) {
            (None, _) => self.since = asked,
            (Some(since), None) => {
                self.total += (now - since).max(0);
                self.since = None;
            }
            (Some(_), Some(_)) => {}
        }
    }

    pub fn millis(&self) -> u64 {
        self.total as u64
    }
}
