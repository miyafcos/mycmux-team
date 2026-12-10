use super::*;
use serde_json::Value;

const PARENT: &str = "01234567-89ab-4cde-8123-456789abcdef";
const CHILD: &str = "c143afd9-50b9-4345-b77c-27d888a72af4";

#[derive(serde::Deserialize)]
struct Case {
    selection: HashMap<String, String>,
    record: Value,
    name: String,
    env: Value,
    tools: String,
    roles: String,
    subagents: String,
}

fn profile(tools: &str) -> Profile {
    let mut selection = HashMap::from([(COLLAB_KEY.to_string(), tools.to_string())]);
    Profile::take_selection(&mut selection).unwrap().unwrap()
}

#[test]
fn every_profile_has_stable_settings_prompt_and_name() {
    let runtime = tempfile::tempdir().unwrap();
    let cases: Vec<Case> = serde_json::from_str(include_str!("fixtures.json")).unwrap();
    for mut case in cases {
        let profile = Profile::take_selection(&mut case.selection).unwrap().unwrap();
        assert!(case.selection.is_empty());
        let prepared = profile.prepare(runtime.path()).unwrap();
        if case.name.is_empty() { assert!(prepared.is_none()); continue; }
        let prepared = prepared.unwrap();
        assert_eq!(prepared.name, case.name);
        assert_eq!(serde_json::from_str::<Value>(&prepared.record).unwrap(), case.record);
        let settings = serde_json::from_slice::<Value>(&fs::read(&prepared.settings).unwrap()).unwrap();
        assert_eq!(settings, serde_json::json!({ "env": case.env }));
        let mut expected = if case.tools.is_empty() { String::new() } else { expected_prompt(&case.tools, &case.roles) };
        if !case.subagents.is_empty() {
            if !expected.is_empty() { expected.push(' '); }
            expected.push_str(&format!("Subagent model candidates: {}. When you start a subagent, pass one of these as its model, choosing by the weight of the task.", case.subagents));
        }
        let prompt = fs::read_to_string(prepared.settings.with_file_name("prompt.txt")).unwrap();
        assert_eq!(prompt, expected);
        assert!(prompt.bytes().all(|value| value.is_ascii_alphanumeric() || b" .,:;=()[]_+/-".contains(&value)));
        assert!(!prepared.settings.with_file_name("profile.json").exists());
    }
}

#[test]
fn singular_records_and_unordered_candidates_converge_on_the_new_profile() {
    let runtime = tempfile::tempdir().unwrap();
    let path = session_path(runtime.path(), PARENT).unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, r#"{"subagent_model":"sonnet","collab":{"grok":{"model":"grok-4.7"}}}"#).unwrap();
    let old = for_session(runtime.path(), PARENT).unwrap();
    copy_record(runtime.path(), PARENT, CHILD).unwrap();
    let line = fs::read_to_string(session_path(runtime.path(), CHILD).unwrap()).unwrap();
    assert_eq!(line.lines().count(), 1);
    assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), serde_json::json!({
        "subagent_models": ["sonnet"], "collab": {"grok": {"models": ["grok-4.7"]}}
    }));
    assert_eq!(old, for_session(runtime.path(), CHILD).unwrap());
    let defaults: Profile = serde_json::from_str(r#"{"subagent_model":null,"collab":{"codex":{"model":""}}}"#).unwrap();
    assert_eq!(defaults.validate().unwrap(), profile("codex"));
    let invalid = serde_json::json!({"subagent_models": ["haiku", "bad model"]});
    assert!(serde_json::from_value::<Profile>(invalid).unwrap().validate().is_err());
}

fn expected_prompt(tools: &str, roles: &str) -> String {
    format!("[mycmux] Collaboration for this session: MYCMUX_COLLAB={tools}.{roles} If the MYCMUX_COLLAB environment variable differs from the value in this prompt, report that collaboration is inactive. At the start, decide the role of each tool (first draft, independent check, both, or none) and state it in one line. Before calling a tool, check its usage quota. At the end, confirm each tool fulfilled its role and report any shortfall. If the mycmux-collab skill is installed, follow it. If your own environment already defines rules for these tools, those take precedence.")
}

#[test]
fn uuid_records_copy_without_replacing_an_existing_profile() {
    let runtime = tempfile::tempdir().unwrap();
    let runtime = runtime.path();
    let original = profile("codex");
    let prepared = original.prepare(runtime).unwrap().unwrap();
    assert!(record(runtime, "../elsewhere", &original).is_err());
    record(runtime, &PARENT.to_uppercase(), &original).unwrap();
    copy_record(runtime, PARENT, CHILD).unwrap();
    assert_eq!(for_session(runtime, CHILD), Some(original.clone()));
    assert!(record(runtime, PARENT, &profile("agy")).is_err());
    assert_eq!(for_session(runtime, PARENT), Some(original));
    fs::rename(runtime.join("claude-launch/profiles"), runtime.join("retired-profiles")).unwrap();
    let rebuilt = for_session(runtime, CHILD).unwrap().prepare(runtime).unwrap().unwrap();
    assert_eq!(rebuilt.name, prepared.name);
    assert!(rebuilt.settings.is_file());
}

#[test]
fn clear_uses_only_the_prior_session_of_the_same_hook_capability() {
    let runtime = tempfile::tempdir().unwrap();
    let runtime = runtime.path();
    let projects = runtime.join("projects");
    let old = "ae4c1241-44c4-488e-a721-58651f94c173";
    let manual = "113dca1d-bd5f-4166-989b-11770ce9c99d";
    let original = profile("codex");
    record(runtime, PARENT, &original).unwrap();
    fs::create_dir_all(projects.join("example")).unwrap();
    let file = projects.join("example").join(format!("{old}.jsonl"));
    fs::write(&file, "").unwrap();
    let proc_start = fs::metadata(&file).unwrap().created().unwrap();
    let mut capability = HookConversations::default();
    assert!(!capability.observe(runtime, &projects, PARENT, proc_start, false).unwrap());
    assert!(capability.observe(runtime, &projects, CHILD, proc_start, false).unwrap());
    assert_eq!(for_session(runtime, CHILD), Some(original));
    assert!(!capability.observe(runtime, &projects, old, proc_start, false).unwrap());
    assert!(!HookConversations::default().observe(runtime, &projects, manual, proc_start, false).unwrap());
    assert!(for_session(runtime, manual).is_none());
}

#[test]
fn missing_optional_record_and_broken_required_record_are_distinct() {
    let root = tempfile::tempdir().unwrap();
    let runtime = root.path();
    assert_eq!(read_session(runtime,PARENT).unwrap(),None);
    let p = profile("agy");
    record(runtime,PARENT,&p).unwrap();
    let path = session_path(runtime,PARENT).unwrap();
    for invalid in [r#"{"collab":"#, r#"{"memo":"unexpected","collab":{}}"#, "{}"] {
        fs::write(&path,invalid).unwrap();
        assert!(read_session(runtime,PARENT).unwrap_err().contains(PARENT));
        assert!(copy_record(runtime,PARENT,CHILD).is_err());
    }
    fs::remove_file(&path).unwrap();
    assert!(read_session(runtime,PARENT).unwrap_err().contains("missing"));
    fs::create_dir(&path).unwrap();
    assert!(read_session(runtime,PARENT).unwrap_err().contains(PARENT));
}

#[test]
fn only_a_verified_clear_can_inherit_without_a_file_creation_time() {
    let start = SystemTime::now();
    for verified in [true, false] {
        assert_eq!(clear_can_inherit(Err(io::ErrorKind::Unsupported.into()), start, verified), verified);
        assert!(!clear_can_inherit(Ok(SystemTime::UNIX_EPOCH), start, verified));
        assert_eq!(clear_can_inherit(Ok(start), start, verified), verified);
    }
}

#[test]
fn reading_a_legacy_profile_marks_its_source_as_required() {
    let root = tempfile::tempdir().unwrap();
    let path = session_path(root.path(), PARENT).unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, r#"{"subagent_model":"sonnet"}"#).unwrap();
    assert!(read_session(root.path(), PARENT).unwrap().is_some());
    fs::remove_file(path).unwrap();
    assert!(read_session(root.path(), PARENT).unwrap_err().contains(PARENT));
    assert_eq!(read_session(root.path(), CHILD).unwrap(), None);
}

#[test]
fn verified_clear_retries_the_same_child_after_an_io_error() {
    let root = tempfile::tempdir().unwrap();
    let runtime = root.path();
    let p = profile("codex");
    record(runtime,PARENT,&p).unwrap();
    let mut hooks = HookConversations::default();
    hooks.remember(PARENT);
    let child_path = session_path(runtime,CHILD).unwrap();
    fs::create_dir(&child_path).unwrap();
    assert!(hooks.observe(runtime,runtime,CHILD,SystemTime::UNIX_EPOCH,true).is_err());
    assert!(hooks.retrying(CHILD));
    fs::remove_dir(&child_path).unwrap();
    assert!(hooks.observe(runtime,runtime,CHILD,SystemTime::UNIX_EPOCH,false).unwrap());
    assert!(!hooks.retrying(CHILD));
    assert_eq!(read_session(runtime,CHILD).unwrap(),Some(p));
}

#[test]
fn rejects_the_same_private_or_malformed_publish_records_as_the_cli() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("../../../tests/fixtures/claude-launch-invalid.json")).unwrap();
    let root = tempfile::tempdir().unwrap();
    let path = session_path(root.path(), PARENT).unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    for case in cases {
        fs::write(&path, case.to_string()).unwrap();
        assert!(read_session(root.path(), PARENT).unwrap_err().contains(PARENT), "{case}");
    }
}

#[test]
fn only_known_legacy_and_plural_wire_shapes_are_accepted() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("../../../tests/fixtures/claude-launch-wire-shapes.json")).unwrap();
    for case in cases {
        let profile = serde_json::from_value::<Profile>(case["profile"].clone());
        assert_eq!(profile.is_ok(), case["accepted"].as_bool().unwrap(), "{case}");
        if let Ok(profile) = profile { assert_eq!(serde_json::json!(profile.subagent_models), case["models"]); }
    }
}

#[test]
fn staged_clone_is_hidden_when_only_the_child_marker_cannot_be_published() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = temp.path();
    let parent = uuid::Uuid::new_v4().to_string();
    let child = uuid::Uuid::new_v4().to_string();
    let choice = profile("agy");
    record(runtime, &parent, &choice).unwrap();
    let blocker = runtime.join(REQUIRED).join(&child);
    std::fs::create_dir(&blocker).unwrap();
    let source = read_session(runtime, &parent).unwrap().unwrap();
    let target = runtime.join("projects/destination").join(format!("{child}.jsonl"));
    let mut copied = false;
    let result = publish_transcript(&target, runtime, &child, Some(&source), |staged| {
        std::fs::write(staged, "{}").map_err(|e| e.to_string())?;
        copied = true;
        assert!(!target.exists());
        Ok(())
    });
    assert!(copied && result.is_err());
    assert!(!target.exists());
    assert_eq!(std::fs::read_dir(target.parent().unwrap()).unwrap().count(), 0);
    assert_eq!(read_session(runtime, &parent).unwrap(), Some(choice));
}
