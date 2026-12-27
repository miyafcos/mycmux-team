//! Keep the process table and file locations local to the test. Both kinds of
//! files go through their production readers, and changes go to the real store.

use super::*;
use crate::livebrief::seat_reader::SeatReader;
use std::fs;
use std::io::Write;

struct CliFiles {
    root: PathBuf,
    start: u64,
}

impl Processes for CliFiles {
    fn started_at(&mut self, _pid: u32) -> Option<u64> {
        Some(self.start)
    }

    fn refresh(&mut self) {}

    fn below(&self, root: u32) -> Vec<u32> {
        vec![root]
    }

    fn config_dirs(&mut self, pids: &[u32]) -> Vec<Vec<PathBuf>> {
        vec![vec![self.root.clone()]; pids.len()]
    }

    fn agent_below(&self, _root: u32) -> Option<u32> {
        // A CLI must be found through its status file.
        None
    }
}

#[derive(Default)]
struct Files {
    readers: HashMap<String, SeatReader>,
    elapsed: Duration,
    rows: usize,
}

impl Records for Files {
    fn read(&mut self, key: &ConversationKey, now: u64, _running: bool) -> Option<NewRows> {
        let start = Instant::now();
        let read = self.readers.get_mut(&key.id).unwrap().read(now).unwrap();
        let new = NewRows {
            rows: read.lines.into_iter().map(|line| line.row).collect(),
            whole: read.whole,
            restarted: read.restarted,
        };
        self.rows += new.rows.len();
        self.elapsed += start.elapsed();
        Some(new)
    }

    fn child_news(&mut self, _parent: &ConversationKey, _id: &str, _now: u64, _asking: bool) -> Result<Option<ChildNews>, ()> {
        unreachable!()
    }

    fn keep_only(&mut self, shown: &HashSet<ConversationKey>) {
        assert_eq!(self.readers.len(), shown.len());
    }
}

#[test]
#[ignore = "measures a minute of seat updates on disk"]
fn seat_worker_cost_for_forty_five_tabs() {
    const TABS: usize = 45;
    const ACTIVE: usize = 20;
    const SECONDS: u64 = 60;
    let folder = tempfile::tempdir().unwrap();
    let sessions = folder.path().join("sessions");
    fs::create_dir(&sessions).unwrap();
    let mut bench = Bench::new(&[], no_marks());
    let start = bench.now / 1_000 - 600;
    let mut files = Files::default();
    for i in 0..TABS {
        let name = format!("cost-{i}");
        let id = bench.tab(&name).agent_session_id.clone().unwrap();
        let path = folder.path().join(format!("{id}.jsonl"));
        files.readers.insert(id.clone(), SeatReader::new(path));
        bench.rows.begins(&id, bench.now - MINUTE);
        if i < ACTIVE {
            let pid = i as u32 + 1;
            bench.terminal(&name, None);
            bench.terminals[i].target.root_pid = Some(pid);
            let report = json!({"pid": pid, "sessionId": id, "startedAt": start * 1_000, "status": "busy"});
            fs::write(sessions.join(format!("{pid}.json")), report.to_string()).unwrap();
        } else {
            bench.rows.ends(&id, bench.now - MINUTE / 2);
        }
    }
    seat_inputs().set_tabs("cost-a", bench.tabs[..ACTIVE].to_vec());
    seat_inputs().set_tabs("cost-b", bench.tabs[ACTIVE..].to_vec());
    let watch = CliWatch::with(CliFiles {
        root: folder.path().into(),
        start,
    });
    let marks = SeatMarks::open(Some(folder.path().join("marks.json")), bench.now);
    let mut worker = Worker::new(bench.worker.hub, files, watch, marks, bench.now);
    let store = SessionStateStore::new();
    let mut rounds = Duration::ZERO;
    let mut publishing = Duration::ZERO;
    let mut written = 0;
    let began = Instant::now();
    for ms in (0..SECONDS * 1_000).step_by(ROUND.as_millis() as usize) {
        std::thread::sleep((began + Duration::from_millis(ms)).saturating_duration_since(Instant::now()));
        let now = bench.now + ms;
        if ms % 1_000 == 0 {
            // Keep all active CLIs writing and changing their seats each second.
            if ms > 0 {
                for tab in &bench.tabs[..ACTIVE] {
                    let id = tab.agent_session_id.as_deref().unwrap();
                    bench.rows.ends(id, now - 100);
                    bench.rows.begins(id, now);
                }
            }
            for (id, rows) in bench.rows.lines.borrow_mut().drain() {
                let path = worker.records.readers[&id].path();
                let mut file = fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
                written += rows.len();
                for row in rows {
                    writeln!(file, "{row}").unwrap();
                }
            }
        }

        let before = Instant::now();
        let listed: Vec<_> = seat_inputs()
            .tabs()
            .filter(|tab| tab.session_id.starts_with("cost-"))
            .cloned()
            .collect();
        let changes = worker.round(&listed, &bench.terminals, now);
        rounds += before.elapsed();
        let before = Instant::now();
        for (tab, change) in changes {
            assert!(tell(&store, &tab, change));
        }
        publishing += before.elapsed();
    }
    seat_inputs().drop_window("cost-a");
    seat_inputs().drop_window("cost-b");
    let ms_per_second = |time: Duration| time.as_secs_f64() * 1_000.0 / SECONDS as f64;
    let reading = worker.records.elapsed;
    let total = ms_per_second(rounds + publishing);
    eprintln!(
        "45 tabs, 20 active: {total:.3} ms/s (records {:.3}, status and decisions {:.3}, store {:.3}), {written} rows",
        ms_per_second(reading),
        ms_per_second(rounds - reading),
        ms_per_second(publishing),
    );
    assert_eq!(worker.records.rows, written);
    assert_eq!(worker.told.len(), TABS);
    let working = worker
        .told
        .values()
        .filter(|t| matches!(t, Told::Seat(d) if d.seat.kind == SeatKind::Working));
    assert_eq!(working.count(), ACTIVE);
    assert!(total <= 50.0, "seat worker took {total:.3} ms/s");
}

#[derive(Default)]
struct MissingRecords {
    every_second: HashSet<String>,
}

impl Records for MissingRecords {
    fn read(&mut self, key: &ConversationKey, _now: u64, running: bool) -> Option<NewRows> {
        if running {
            self.every_second.insert(key.id.clone());
        }
        None
    }

    fn child_news(&mut self, _parent: &ConversationKey, _id: &str, _now: u64, _asking: bool) -> Result<Option<ChildNews>, ()> {
        unreachable!()
    }

    fn keep_only(&mut self, _shown: &HashSet<ConversationKey>) {}
}

#[test]
fn idle_clis_allow_missing_records_to_back_off_except_for_grok() {
    let mut b = Bench::new(&[], no_marks());
    let start = b.now / 1_000 - 600;
    let mut table = Table::default();
    for pid in 1..=12 {
        table.0.insert(pid, start);
        let kind = match pid {
            11 => "codex",
            12 => "grok",
            _ => "claude",
        };
        b.hookless(&format!("poll-{pid}"), kind, pid);
    }
    let mut worker = Worker::new(b.worker.hub, MissingRecords::default(), CliWatch::with(table), no_marks(), b.now);
    worker.round(&b.tabs, &b.terminals, b.now);
    assert_eq!(worker.processes.values().flatten().count(), 12);
    let mut expected = HashSet::from(["poll-12-talk".to_string()]);
    for second in 1..=60 {
        let now = b.now + second * 1_000;
        if second == 31 {
            let busy = SeatEvent::StatusFile { status: "busy".into(), waiting_for: None, process: None };
            worker.hub.send("poll-1", None, busy);
            worker.round(&b.tabs, &b.terminals, now - 500);
            expected.insert("poll-1-talk".into());
        }
        worker.round(&b.tabs, &b.terminals, now);
        assert_eq!(worker.records.every_second, expected, "second {second}");
        worker.records.every_second.clear();
    }
}
