use super::*;
use crate::ailog::{db, heavy_aggregate, query, rollup, schema, summarize};

fn init(conn: &Connection) {
    schema::init(conn).unwrap();
    apply(conn).unwrap();
}

fn state(conn: &Connection, key: &str) -> String {
    conn.query_row("SELECT value FROM index_state WHERE key=?1", [key], |r| r.get(0)).unwrap()
}

fn number(conn: &Connection, sql: &str) -> f64 {
    conn.query_row(sql, [], |r| r.get(0)).unwrap()
}

fn finish(conn: &Connection) {
    for _ in 0..10 {
        if reprice_batch(conn).unwrap() {
            return;
        }
    }
    panic!("repair did not finish");
}

#[test]
fn v3_repairs_prices_before_ingestion_and_cached_amounts_only_in_the_worker() {
    // In-memory databases share a writer gate with unrelated parallel tests.
    let dir = tempfile::tempdir().unwrap();
    let mut conn = Connection::open(dir.path().join("reprice.db")).unwrap();
    init(&conn);
    let generation = state(&conn, "price_generation").parse::<i64>().unwrap();
    conn.execute_batch(
        "UPDATE price SET cache_read_per_mtok=0.20 WHERE model='sonnet-5.5';
         INSERT INTO session(kind,session_id,cost_usd) VALUES
            ('claude','old',0.20), ('codex','gone',0), ('codex','copy',0);
         INSERT INTO turn(kind,session_id,seq,ts,model,model_family,cache_read_tokens,cost_usd,usage_state)
         VALUES ('claude','old',0,100,'claude-sonnet-5-5','sonnet-5.5',1000000,0.20,'canonical'),
                ('claude','old',1,200,'claude-opus-5-6','claude-opus-5-6',1000000,0,'legacy'),
                ('claude','old',2,300,'claude-sonnet-5-6','claude-sonnet-5-6',1000000,0,'legacy'),
                ('codex','gone',0,400,'gpt-6.3-astra','gpt-6.3-astra',100000,0,'canonical'),
                ('codex','copy',0,400,'gpt-6.3-astra','gpt-6.3-astra',100000,0,'replay');
         INSERT INTO turn(kind,session_id,seq,ts,model,input_tokens,output_tokens)
            VALUES ('codex','gone',1,86400000,'gpt-6.1-terra',300000,20000);
         INSERT INTO summary(kind,session_id,created_at,summary) VALUES ('codex','gone',0,'keep');"
    ).unwrap();
    rollup::mark_all_dirty(&conn).unwrap();
    rollup::rebuild_dirty(&conn).unwrap();
    init(&conn);
    assert_eq!(state(&conn, "price_catalog_version"), "3");
    assert_eq!(state(&conn, "price_generation"), (generation + 1).to_string());
    let table = PriceTable::load(&conn).unwrap();
    assert_eq!(table.lookup("claude-sonnet-5-5").unwrap().price.cache_read, 0.10);
    assert_eq!(number(&conn, "SELECT cost_usd FROM session WHERE session_id='old'"), 0.20);
    assert!(heavy_aggregate::reconcile_startup(&conn, &|_| Ok(())).unwrap());
    finish(&conn);
    let old = number(&conn, "SELECT cost_usd FROM session WHERE session_id='old'");
    assert!((old - 0.40).abs() < 1e-10);
    assert_eq!(number(&conn, "SELECT model_count FROM session WHERE session_id='old'"), 3.0);
    assert_eq!(number(&conn, "SELECT COUNT(*) FROM session WHERE primary_model='opus-5.6'"), 1.0);
    assert_eq!(number(&conn, "SELECT COUNT(*) FROM turn WHERE model_family='gpt-6.1' AND model_variant='terra'"), 1.0);
    assert_eq!(number(&conn, "SELECT cost_usd FROM session WHERE session_id='copy'"), 0.0);
    assert!((number(&conn, "SELECT cost_usd FROM session WHERE session_id='gone'") - 0.79).abs() < 1e-10);
    assert_eq!(number(&conn, "SELECT COUNT(*) FROM summary WHERE summary='keep'"), 1.0);
    assert!(rollup::ready(&conn).unwrap());
    assert_eq!(number(&conn, "SELECT COUNT(*) FROM heavy_aggregate_dirty"), 2.0);
    for table in ["rollup_turn_session_day", "rollup_turn_session_day_v2"] {
        let value = |expr| number(&conn, &format!(
            "SELECT SUM({expr}) FROM {table} WHERE session_id!='copy'"
        ));
        assert!((value("cost_usd") - 1.19).abs() < 1e-10);
        assert!((value("ingest_cost_usd") - 1.04).abs() < 1e-10);
        assert!((value("generate_cost_usd") - 0.15).abs() < 1e-10);
    }
    for _ in 0..5 {
        if heavy_aggregate::build_next(&mut conn, Some(u64::MAX), &|_| Ok(())).unwrap()
            == heavy_aggregate::Step::Complete { break; }
    }
    assert!((number(&conn, "SELECT SUM(cost_usd) FROM heavy_rhythm_day") - 1.19).abs() < 1e-10);
    let revision = state(&conn, "report_revision");
    init(&conn);
    finish(&conn);
    assert_eq!(state(&conn, "report_revision"), revision);
    assert_eq!(state(&conn, "price_generation"), (generation + 1).to_string());
}

#[test]
fn reopening_after_an_older_writer_preserves_manual_rates_and_reported_grok_costs() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("upgrade.db");
    let conn = Connection::open(&path).unwrap();
    init(&conn);
    conn.execute_batch(
        "UPDATE price SET cache_read_per_mtok=7,source='user',updated_at=111 WHERE model='sonnet-5.5';
         INSERT INTO session(kind,session_id,cost_usd) VALUES ('claude','manual',0),('grok','reported',9);
         INSERT INTO turn(kind,session_id,seq,ts,model,cache_read_tokens,cost_usd)
          VALUES ('claude','manual',0,100,'claude-sonnet-5-5',1000000,0),
                 ('grok','reported',0,100,'grok-4.7',1000000,9);"
    ).unwrap();
    drop(conn);
    for _ in 0..2 {
        let conn = Connection::open(&path).unwrap();
        init(&conn);
        finish(&conn);
        assert_eq!(number(&conn, "SELECT cost_usd FROM session WHERE kind='claude'"), 7.0);
        assert_eq!(number(&conn, "SELECT cost_usd FROM session WHERE kind='grok'"), 9.0);
        assert_eq!(number(&conn, "SELECT cost_usd FROM turn WHERE kind='grok'"), 9.0);
        assert_eq!(number(&conn, "SELECT generate_cost_usd FROM turn WHERE kind='grok'"), 0.0);
        let table = PriceTable::load(&conn).unwrap();
        assert_eq!(table.lookup("claude-sonnet-5-5").unwrap().updated_at, 111);
        assert_eq!(state(&conn, "price_catalog_version"), "3");
        drop(conn);
        // A v3 writer advances the existing report revision only.
        let old = Connection::open(&path).unwrap();
        old.execute_batch("UPDATE session SET cost_usd=0 WHERE kind='claude';
                           UPDATE turn SET cost_usd=0 WHERE kind='claude';").unwrap();
    }
}

fn edit_price(conn: &mut Connection) {
    let mut rate = query::get_prices(conn).unwrap().into_iter()
        .find(|row| row.model == "sonnet-5.5").unwrap();
    rate.input_per_mtok += 1.0;
    query::set_price(conn, &rate).unwrap();
}

#[test]
fn summaries_and_manual_rates_do_not_restart_a_finished_repair() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = Connection::open(dir.path().join("finished.db")).unwrap();
    init(&conn);
    conn.execute("INSERT INTO session(kind,session_id) VALUES('codex','s')", []).unwrap();
    init(&conn);
    finish(&conn);
    assert_eq!(repair_cursor(&conn).unwrap(), -1);

    for success in [true, false] {
        summarize::save_summary_for_writer_test(&mut conn, "codex", "s", success).unwrap();
        init(&conn);
        assert_eq!(repair_cursor(&conn).unwrap(), -1);
    }
    edit_price(&mut conn);
    init(&conn);
    assert_eq!(repair_cursor(&conn).unwrap(), -1);
}

#[test]
fn summaries_and_manual_rates_preserve_an_older_writers_revision_gap() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = Connection::open(dir.path().join("older.db")).unwrap();
    init(&conn);
    let checkpoint = state(&conn, "price_repair_revision");
    // An older writer advances the report revision alone.
    conn.execute("INSERT INTO session(kind,session_id) VALUES('codex','s')", []).unwrap();
    assert_ne!(state(&conn, "report_revision"), checkpoint);
    for success in [true, false] {
        summarize::save_summary_for_writer_test(&mut conn, "codex", "s", success).unwrap();
        assert_eq!(state(&conn, "price_repair_revision"), checkpoint);
    }
    edit_price(&mut conn);
    assert_eq!(state(&conn, "price_repair_revision"), checkpoint);
    init(&conn);
    assert_eq!(repair_cursor(&conn).unwrap(), 0);
}

#[test]
fn progress_is_atomic_resumable_and_yields_to_foreground_writes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("resume.db");
    let mut conn = Connection::open(&path).unwrap();
    init(&conn);
    for id in 0..(REPRICE_BATCH + 1) {
        let id = id.to_string();
        conn.execute("INSERT INTO session(kind,session_id) VALUES('codex',?1)", [&id]).unwrap();
        conn.execute("INSERT INTO turn(kind,session_id,seq,ts,model,input_tokens)
            VALUES('codex',?1,0,100,'gpt-6.1-terra',1000)", [&id]).unwrap();
    }
    init(&conn);
    let other = Connection::open(&path).unwrap();
    let writer = db::write_transaction(&other).unwrap();
    assert!(!reprice_batch(&conn).unwrap());
    assert_eq!(number(&other, "SELECT SUM(cost_usd) FROM session"), 0.0);
    drop(writer);
    conn.execute_batch("CREATE TEMP TRIGGER fail_repair BEFORE UPDATE ON session
        WHEN NEW.session_id='1' BEGIN SELECT RAISE(ABORT,'stop'); END;").unwrap();
    assert!(reprice_batch(&conn).is_err());
    assert_eq!(number(&other, "SELECT SUM(cost_usd) FROM turn"), 0.0);
    conn.execute_batch("DROP TRIGGER fail_repair").unwrap();
    assert!(!reprice_batch(&conn).unwrap());
    assert_eq!(number(&other, "SELECT COUNT(*) FROM session WHERE cost_usd>0"), REPRICE_BATCH as f64);
    let cursor = state(&conn, "price_repair_cursor");
    assert!(repair_cursor(&conn).unwrap() > 0);
    summarize::save_summary_for_writer_test(&mut conn, "codex", "0", true).unwrap();
    drop(conn);
    drop(other);
    let conn = Connection::open(&path).unwrap();
    init(&conn);
    assert_eq!(state(&conn, "price_repair_cursor"), cursor);
    finish(&conn);
    assert_eq!(number(&conn, "SELECT COUNT(*) FROM session WHERE cost_usd=0"), 0.0);
}

#[test]
fn memory_pause_can_resume_automatically_or_be_overridden_for_the_entire_job() {
    let mut job = RepriceJob::default();
    assert_eq!(job.check_memory(MIN_REPRICE_MEMORY - 1), RepriceStatus::Waiting);
    assert_eq!(job.check_memory(MIN_REPRICE_MEMORY), RepriceStatus::Running);
    assert_eq!(job.check_memory(0), RepriceStatus::Waiting);
    job.force = true;
    for _ in 0..2 {
        assert_eq!(job.check_memory(0), RepriceStatus::Running);
    }
}
