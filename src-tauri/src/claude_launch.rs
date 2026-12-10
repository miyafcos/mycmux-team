use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::SystemTime;
use uuid::Uuid;

pub(crate) const PROFILE_KEY: &str = "MYCMUX_LAUNCH_PROFILE";
pub(crate) const RECORD_KEY: &str = "MYCMUX_LAUNCH_PROFILE_RECORD";
pub(crate) const FRESH_KEY: &str = "MYCMUX_LAUNCH_CLAUDE_FRESH";
const FORMAT: &str = "v3";
pub(crate) const COLLAB_KEY: &str = "MYCMUX_LAUNCH_COLLAB";
pub(crate) const SUBAGENT_KEY: &str = "MYCMUX_LAUNCH_SUBAGENT_MODELS";
pub(crate) const SESSIONS: &str = "claude-launch/sessions";

#[derive(Deserialize)]
struct ModelChoice {
    value: String,
}

#[derive(Deserialize)]
struct Tool {
    models: Vec<ModelChoice>,
    id: String,
    env: String,
    prompt: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalog {
    subagent_models: Vec<ModelChoice>,
    tools: Vec<Tool>,
}

static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/lib/claudeLaunchCatalog.json"))
        .expect("the bundled Claude launch catalog is valid")
});

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "StoredToolChoices")]
pub(crate) struct ToolChoices {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    models: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "StoredProfile")]
pub(crate) struct Profile {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    subagent_models: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    collab: BTreeMap<String, ToolChoices>,
}

// Keep absence separate from an explicitly null legacy default so that
// supplying both field names is rejected even when one is null.
fn present<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where D: serde::Deserializer<'de>, T: Deserialize<'de> {
    Option::<T>::deserialize(de).map(Some)
}

fn stored_models(single: Option<Option<String>>, many: Option<Option<Vec<String>>>) -> Result<Vec<String>, String> {
    match (single, many) {
        (Some(_), Some(_)) => Err("Conflicting singular and plural Claude launch fields".into()),
        (_, Some(values)) => values.ok_or_else(|| "Expected a list of Claude launch models".into()),
        (value, None) => Ok(value.flatten().filter(|s| !s.is_empty()).into_iter().collect()),
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct StoredToolChoices {
    #[serde(deserialize_with = "present")]
    model: Option<Option<String>>,
    #[serde(deserialize_with = "present")]
    models: Option<Option<Vec<String>>>,
    effort: Option<String>,
}

impl TryFrom<StoredToolChoices> for ToolChoices {
    type Error = String;
    fn try_from(value: StoredToolChoices) -> Result<Self, Self::Error> {
        Ok(Self { models: stored_models(value.model, value.models)?, effort: value.effort })
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct StoredProfile {
    #[serde(deserialize_with = "present")]
    subagent_model: Option<Option<String>>,
    #[serde(deserialize_with = "present")]
    subagent_models: Option<Option<Vec<String>>>,
    collab: BTreeMap<String, ToolChoices>,
}

impl TryFrom<StoredProfile> for Profile {
    type Error = String;
    fn try_from(value: StoredProfile) -> Result<Self, Self::Error> {
        Ok(Self { subagent_models: stored_models(value.subagent_model, value.subagent_models)?, collab: value.collab })
    }
}

fn model_list(value: Option<&str>) -> Vec<String> {
    value.filter(|v| !v.is_empty()).map_or_else(Vec::new, |v| v.split(',').map(str::to_owned).collect())
}

fn normalize_models(models: &mut Vec<String>, catalog: &[ModelChoice]) -> Result<(), String> {
    if models.iter().any(|value| !crate::commands::terminal::is_launch_spec_value(value)) {
        return Err("Invalid Claude launch model".into());
    }
    // Preserve safe model IDs from newer peers, after known choices in stable order.
    models.sort_unstable_by(|a, b| {
        let rank = |value: &str| catalog.iter().position(|item| item.value == value).unwrap_or(usize::MAX);
        rank(a).cmp(&rank(b)).then_with(|| a.cmp(b))
    });
    models.dedup();
    Ok(())
}

impl Profile {
    pub(crate) fn contains(&self, tool: &str) -> bool {
        self.collab.contains_key(tool)
    }

    pub(crate) fn is_default(&self) -> bool {
        self.subagent_models.is_empty() && self.collab.is_empty()
    }

    pub(crate) fn validate(mut self) -> Result<Self, String> {
        use crate::commands::terminal::is_launch_spec_value;
        normalize_models(&mut self.subagent_models, &CATALOG.subagent_models)?;
        for (id, choices) in &mut self.collab {
            let tool = CATALOG.tools.iter().find(|tool| tool.id == *id)
                .ok_or("Unknown Claude collaboration tool")?;
            normalize_models(&mut choices.models, &tool.models)?;
            if choices.effort.as_deref().is_some_and(|value| !is_launch_spec_value(value)) {
                return Err(format!("Invalid {id} collaboration effort"));
            }
        }
        Ok(self)
    }

    pub(crate) fn take_selection(env: &mut HashMap<String, String>) -> Result<Option<Self>, String> {
        let members = env.remove(COLLAB_KEY);
        let subagent = env.remove(SUBAGENT_KEY);
        let mut profile = Self {
            subagent_models: model_list(subagent.as_deref()),
            ..Self::default()
        };
        for id in members.as_deref().filter(|value| !value.is_empty() && *value != "none").into_iter().flat_map(|value| value.split(',')) {
            if profile.collab.insert(id.to_string(), ToolChoices::default()).is_some() {
                return Err("Duplicate Claude collaboration tool".into());
            }
        }
        for tool in &CATALOG.tools {
            let pick = env.remove(&format!("MYCMUX_LAUNCH_COLLAB_{}_MODELS", tool.id.to_ascii_uppercase()));
            let effort = env.remove(&format!("MYCMUX_LAUNCH_COLLAB_{}_EFFORT", tool.id.to_ascii_uppercase()));
            let choices = ToolChoices {
                models: model_list(pick.as_deref()),
                effort: effort.filter(|value| !value.is_empty()),
            };
            if let Some(selected) = profile.collab.get_mut(&tool.id) {
                *selected = choices;
            } else if choices != ToolChoices::default() {
                return Err(format!("{} collaboration options require selecting {}", tool.id, tool.id));
            }
        }
        if members.is_none() && subagent.is_none() && profile.is_default() { return Ok(None); }
        profile.validate().map(Some)
    }

    fn tool_ids(&self) -> String {
        CATALOG.tools.iter().filter(|tool| self.contains(&tool.id))
            .map(|tool| tool.id.as_str()).collect::<Vec<_>>().join(",")
    }

    pub(crate) fn process_env(&self) -> BTreeMap<String, String> {
        let mut env = BTreeMap::new();
        if !self.subagent_models.is_empty() {
            env.insert("MYCMUX_SUBAGENT_MODELS".into(), self.subagent_models.join(","));
        }
        if !self.collab.is_empty() {
            env.insert("MYCMUX_COLLAB".into(), self.tool_ids());
        }
        for tool in &CATALOG.tools {
            let Some(choices) = self.collab.get(&tool.id) else { continue };
            env.insert(tool.env.clone(), "1".into());
            if !choices.models.is_empty() {
                env.insert(format!("MYCMUX_COLLAB_{}_MODELS", tool.id.to_ascii_uppercase()), choices.models.join(","));
            }
            if let Some(effort) = &choices.effort {
                env.insert(format!("MYCMUX_COLLAB_{}_EFFORT", tool.id.to_ascii_uppercase()), effort.clone());
            }
        }
        env
    }

    fn prompt(&self) -> String {
        let subagents = if self.subagent_models.is_empty() { String::new() } else {
            format!("Subagent model candidates: {}. When you start a subagent, pass one of these as its model, choosing by the weight of the task.", self.subagent_models.join(", "))
        };
        if self.collab.is_empty() { return subagents; }
        let mut prompt = format!("[mycmux] Collaboration for this session: MYCMUX_COLLAB={}.", self.tool_ids());
        for tool in &CATALOG.tools {
            let Some(choices) = self.collab.get(&tool.id) else { continue };
            let mut options = Vec::new();
            if !choices.models.is_empty() { options.push(format!("models: {}", choices.models.join(", "))); }
            if let Some(effort) = &choices.effort { options.push(format!("effort {effort}")); }
            if !choices.models.is_empty() { options.push("pick the model that fits each role".into()); }
            let instruction = if options.is_empty() { "use its own defaults".into() } else { options.join("; ") };
            prompt.push_str(&format!(" {} ({}=1, {instruction}).", tool.prompt, tool.env));
        }
        prompt.push_str(" If the MYCMUX_COLLAB environment variable differs from the value in this prompt, report that collaboration is inactive. At the start, decide the role of each tool (first draft, independent check, both, or none) and state it in one line. Before calling a tool, check its usage quota. At the end, confirm each tool fulfilled its role and report any shortfall. If the mycmux-collab skill is installed, follow it. If your own environment already defines rules for these tools, those take precedence.");
        if !subagents.is_empty() { prompt.push(' '); prompt.push_str(&subagents); }
        prompt
    }

    pub(crate) fn prepare(&self, runtime: &Path) -> Result<Option<Prepared>, String> {
        if self.is_default() { return Ok(None); }
        let profile = self.clone().validate()?;
        let json = serde_json::to_vec(&profile).map_err(|error| error.to_string())?;
        let name = name_for(&json);
        let record = String::from_utf8(json).map_err(|error| error.to_string())?;
        let directory = runtime.join("claude-launch").join("profiles").join(&name);
        let env = profile.process_env();
        let settings = directory.join("settings.json");
        let prompt_text = profile.prompt();
        if !prompt_text.bytes().all(|byte| byte.is_ascii_alphanumeric() || b" .,:;=()[]_/-+".contains(&byte)) {
            return Err("Claude launch prompt contains an unsupported character".into());
        }
        let body = serde_json::to_vec(&serde_json::json!({ "env": env })).map_err(|error| error.to_string())?;
        write(&settings, &body).map_err(|error| error.to_string())?;
        write(&directory.join("prompt.txt"), prompt_text.as_bytes()).map_err(|error| error.to_string())?;
        // ponytail: At most a few KiB per distinct combination. If the catalog
        // grows enough for this to matter, sweep unreferenced profile IDs after
        // session retention and retain recently modified profiles.
        Ok(Some(Prepared { name, settings, prompt_text, env, record }))
    }
}

pub(crate) struct Prepared {
    pub(crate) name: String,
    pub(crate) settings: PathBuf,
    pub(crate) prompt_text: String,
    pub(crate) env: BTreeMap<String, String>,
    pub(crate) record: String,
}

fn write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if fs::read(path).is_ok_and(|current| current == bytes) { return Ok(()); }
    let directory = path.parent().expect("Claude launch file has a directory");
    fs::create_dir_all(directory)?;
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    file.write_all(bytes)?;
    match file.persist(path) {
        Ok(_) => Ok(()),
        Err(_) if fs::read(path).is_ok_and(|current| current == bytes) => Ok(()),
        Err(error) => Err(error.error),
    }
}

fn name_for(bytes: &[u8]) -> String {
    let digest = format!("{:x}", Sha256::digest(bytes));
    format!("{FORMAT}-{}", &digest[..24])
}

pub(crate) fn session_path(runtime: &Path, session: &str) -> Option<PathBuf> {
    if session.len() != 36 { return None; }
    let id = Uuid::parse_str(session).ok()?;
    Some(runtime.join(SESSIONS).join(id.to_string()))
}

pub(crate) const REQUIRED: &str = "claude-launch/required";
pub(crate) const CLAIMS: &str = "claude-launch/claims";

fn required_path(runtime: &Path, path: &Path) -> PathBuf {
    runtime.join(REQUIRED).join(path.file_name().expect("canonical session UUID"))
}

fn mark_required(runtime: &Path, record: &Path) -> io::Result<()> {
    let marker = required_path(runtime, record);
    if marker.is_file() { return Ok(()); }
    fs::create_dir_all(marker.parent().unwrap())?;
    fs::OpenOptions::new().write(true).create(true).truncate(false).open(marker).map(|_| ())
}

pub(crate) fn read_session(runtime: &Path, session: &str) -> Result<Option<Profile>, String> {
    let Some(path) = session_path(runtime, session) else { return Ok(None); };
    let failure = |why: String| format!("Claude launch record {session}: {why}");
    let line = match fs::read_to_string(&path) {
        Ok(line) => line,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if required_path(runtime, &path).try_exists().map_err(|e| failure(e.to_string()))? {
                return Err(failure("required record is missing".into()));
            }
            return Ok(None);
        }
        Err(error) => return Err(failure(error.to_string())),
    };
    let profile: Profile = serde_json::from_str(&line).map_err(|e| failure(e.to_string()))?;
    let profile = profile.validate().map_err(failure)?;
    if profile.is_default() { return Err(failure("empty profile in a recorded conversation".into())); }
    mark_required(runtime, &path).map_err(|e| failure(e.to_string()))?;
    Ok(Some(profile))
}

// History lists may omit the badge on a broken entry. Opening it still reports the error.
pub(crate) fn for_session(runtime: &Path, session: &str) -> Option<Profile> {
    read_session(runtime, session).ok().flatten()
}

/// Files created exclusively for a conversation that has not started yet.
#[derive(Debug, Default)]
pub(crate) struct PendingConversation(Vec<(PathBuf, fs::File)>);

impl PendingConversation {
    pub(crate) fn own(&mut self, path: PathBuf, file: fs::File) { self.0.push((path, file)); }

    pub(crate) fn finish<T, E>(mut self, spawned: Result<T, E>) -> Result<T, E> {
        if spawned.is_ok() { self.0.clear(); }
        spawned
    }
}

impl Drop for PendingConversation {
    fn drop(&mut self) {
        use crate::util::atomic_write::DiskStamp;
        // Release the UUID claim last. A path replaced by a different file
        // belongs to its new owner, even if it has identical contents.
        for (path, original) in self.0.iter().rev() {
            let same = DiskStamp::read(original).ok().is_some_and(|owned|
                fs::File::open(path).and_then(|f| DiskStamp::read(&f)).is_ok_and(|current| current == owned));
            if same {
                if let Err(error) = fs::remove_file(path) {
                    eprintln!("Could not roll back new Claude conversation file {}: {error}", path.display());
                }
            }
        }
    }
}

pub(crate) fn record(runtime: &Path, session: &str, profile: &Profile) -> Result<(), String> {
    publish_record(runtime, session, profile).map(|_| ())
}

fn publish_record(runtime: &Path, session: &str, profile: &Profile) -> Result<bool, String> {
    let mut pending = PendingConversation::default();
    let published = publish_pending_record(runtime, session, profile, &mut pending);
    pending.finish(published)
}

pub(crate) fn publish_pending_record(runtime: &Path, session: &str, profile: &Profile, pending: &mut PendingConversation) -> Result<bool, String> {
    if profile.is_default() { return Ok(false); }
    let path = session_path(runtime, session).ok_or("Invalid Claude conversation UUID")?;
    let profile = profile.clone().validate()?;
    let line = serde_json::to_string(&profile).map_err(|error| error.to_string())?;
    let directory = path.parent().expect("Claude conversation marker has a directory");
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    writeln!(file, "{line}").map_err(|error| error.to_string())?;
    let marker = required_path(runtime, &path);
    fs::create_dir_all(marker.parent().unwrap()).map_err(|e| e.to_string())?;
    match fs::OpenOptions::new().write(true).create_new(true).open(&marker) {
        Ok(file) => pending.own(marker, file),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            mark_required(runtime, &path).map_err(|e| e.to_string())?;
        }
        Err(error) => return Err(error.to_string()),
    }
    match file.persist_noclobber(&path) {
        Ok(file) => { pending.own(path, file); Ok(true) }
        Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
            if read_session(runtime, session)?.as_ref() == Some(&profile) { Ok(false) }
            else { Err("Claude conversation already has a launch profile".into()) }
        }
        Err(error) => Err(error.error.to_string()),
    }
}

#[cfg(test)]
pub(crate) fn copy_record(runtime: &Path, from: &str, to: &str) -> Result<(), String> {
    if let Some(profile) = read_session(runtime, from)? { record(runtime, to, &profile)?; }
    Ok(())
}

/// Keep a clone out of the history list until both its contents and its
/// conversation profile are ready. No existing transcript can be overwritten.
pub(crate) fn publish_transcript(
    target: &Path, runtime: &Path, id: &str, profile: Option<&Profile>,
    copy: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    let parent = target.parent().ok_or("Missing transcript directory")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let staged = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?.into_temp_path();
    copy(&staged)?;
    let wrote = profile.map(|p| publish_record(runtime, id, p)).transpose()?.unwrap_or(false);
    if let Err(error) = staged.persist_noclobber(target) {
        if wrote {
            if let Some(path) = session_path(runtime, id) {
                let _ = fs::remove_file(required_path(runtime, &path));
                let _ = fs::remove_file(path);
            }
        }
        return Err(format!("Could not publish transcript {id}: {error}"));
    }
    Ok(())
}

fn clear_can_inherit(created: io::Result<SystemTime>, started: SystemTime, verified_clear: bool) -> bool {
    created.map(|timestamp| timestamp > started || (verified_clear && timestamp == started)).unwrap_or(verified_clear)
}

#[derive(Default)]
pub(crate) struct HookConversations {
    previous: Option<String>,
    pending_clear: Option<String>,
}

impl HookConversations {
    pub(crate) fn retrying(&self, session: &str) -> bool { self.pending_clear.as_deref() == Some(session) }

    pub(crate) fn remember(&mut self, session: &str) {
        if session.len() == 36 && Uuid::parse_str(session).is_ok() {
            self.previous = Some(session.to_string());
            self.pending_clear = None;
        }
    }

    pub(crate) fn observe(
        &mut self, runtime: &Path, projects: &Path, session: &str, process_started_at: SystemTime, clear: bool,
    ) -> Result<bool, String> {
        if session_path(runtime, session).is_none() || self.previous.as_deref() == Some(session) { return Ok(false); }
        if clear { self.pending_clear = Some(session.to_owned()); }
        let verified_clear = self.retrying(session);
        let mut copied = false;
        if let Some(previous) = &self.previous {
            let target = session_path(runtime, session).unwrap();
            let missing = if verified_clear && !target.try_exists().map_err(|e| e.to_string())? {
                true
            } else { read_session(runtime, session)?.is_none() };
            if missing {
                if let Some(profile) = read_session(runtime, previous)? {
                    let eligible = match crate::agent_transcript::locate_claude_transcript_exact(projects, "", session) {
                        Ok(file) => clear_can_inherit(fs::metadata(file).and_then(|m| m.created()), process_started_at, verified_clear),
                        Err(_) => true,
                    };
                    if eligible { record(runtime, session, &profile)?; copied = true; }
                }
            }
        }
        self.remember(session);
        Ok(copied)
    }
}

#[cfg(test)]
mod tests;
