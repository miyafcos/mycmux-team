use super::*;

#[test]
fn claude_args_are_stable() {
    assert_eq!(
        AiConfig {
            provider: AiProvider::ClaudeCode,
            model: "m".into(),
            effort: "high".into()
        }
        .args(),
        [
            "-p",
            "--model",
            "m",
            "--output-format",
            "text",
            "--effort",
            "high",
            "--setting-sources=",
            "--strict-mcp-config",
            "--disable-slash-commands"
        ]
    );
}
#[test]
fn codex_args_are_stable() {
    assert_eq!(
        AiConfig {
            provider: AiProvider::Codex,
            model: "m".into(),
            effort: "xhigh".into()
        }
        .args(),
        [
            "exec",
            "--model",
            "m",
            "--ignore-user-config",
            "-c",
            "model_reasoning_effort=xhigh",
            "-c",
            "features.fast_mode=false",
            "-"
        ]
    );
}
#[test]
fn args_never_contain_the_prompt() {
    assert!(!AiConfig::default()
        .args()
        .iter()
        .any(|arg| arg.contains("prompt body")));
}
#[test]
fn blank_model_falls_back_to_provider_default() {
    assert_eq!(
        AiConfig {
            model: "  ".into(),
            ..AiConfig::default()
        }
        .sanitized_model(),
        INITIAL_CODEX_MODEL
    );
}
#[test]
fn dash_prefixed_model_falls_back_to_provider_default() {
    assert_eq!(
        AiConfig {
            model: "--bad".into(),
            ..AiConfig::default()
        }
        .sanitized_model(),
        INITIAL_CODEX_MODEL
    );
}
#[test]
fn control_char_model_falls_back_to_provider_default() {
    assert_eq!(
        AiConfig {
            model: "bad\nmodel".into(),
            ..AiConfig::default()
        }
        .sanitized_model(),
        INITIAL_CODEX_MODEL
    );
}
#[test]
fn arbitrary_unknown_model_is_passed_through() {
    assert_eq!(
        AiConfig {
            model: "future-model".into(),
            ..AiConfig::default()
        }
        .sanitized_model(),
        "future-model"
    );
}
#[test]
fn unknown_provider_string_falls_back_to_codex() {
    assert_eq!(AiProvider::from_storage("other"), AiProvider::Codex);
}
#[test]
fn env_strips_every_mycmux_variable() {
    let env = sanitized_env([
        ("PATH".into(), "safe".into()),
        ("mycmux_resume".into(), "x".into()),
        ("MYCMUX_X".into(), "x".into()),
    ]);
    assert_eq!(env.get("PATH").map(String::as_str), Some("safe"));
    assert!(!env
        .keys()
        .any(|key| key.to_ascii_uppercase().starts_with("MYCMUX_")));
}

fn listed(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| id.to_string()).collect()
}

fn settings(value: serde_json::Value) -> AppSettings {
    let mut base = serde_json::json!({ "font_size": 14, "theme_id": "yoru-cafe" });
    base.as_object_mut()
        .unwrap()
        .extend(value.as_object().unwrap().clone());
    serde_json::from_value(base).unwrap()
}

#[test]
fn codex_family_takes_the_newest_listed_model() {
    let list = listed(&[
        "gpt-6-astra",
        "gpt-6.3-astra",
        "gpt-6.10-astra",
        "gpt-5.6-astra",
        "gpt-7.0-sol",
        "not-a-model-astra",
    ]);
    let pick = |family: &str, stored: &str| family_model(AiProvider::Codex, family, stored, &list);
    assert_eq!(pick("astra", "gpt-6-astra"), "gpt-6.10-astra");
    assert_eq!(pick("sol", ""), "gpt-7.0-sol");
}

#[test]
fn codex_family_without_a_list_keeps_its_own_saved_name() {
    let pick = |family: &str, stored: &str| family_model(AiProvider::Codex, family, stored, &[]);
    assert_eq!(pick("sol", "gpt-6.1-sol"), "gpt-6.1-sol");
    assert_eq!(pick("luna", "gpt-6.3-astra"), "gpt-6-luna");
    assert_eq!(pick("astra", ""), INITIAL_CODEX_MODEL);
}

#[test]
fn claude_family_is_passed_as_an_alias() {
    assert_eq!(
        family_model(AiProvider::ClaudeCode, "opus", "claude-opus-5", &[]),
        "opus"
    );
}

#[test]
fn the_new_switch_wins_and_an_unsaved_one_falls_back() {
    let enabled =
        |value| feature_config_from(&settings(value), AiFeature::TabSweep, &[]).is_some();
    assert!(!enabled(serde_json::json!({ "ai_enabled": false })));
    assert!(enabled(serde_json::json!({ "ai_enabled": true })));
    assert!(enabled(
        serde_json::json!({ "ai_enabled": false, "ai_link_enabled": true })
    ));
    assert!(!enabled(
        serde_json::json!({ "ai_enabled": true, "ai_link_enabled": false })
    ));
}

/// What 0.91.4 reads is exactly these three values.
fn read_by_0_91_4(settings: &AppSettings) -> (String, String, bool) {
    (
        settings.ai_provider.clone(),
        settings.ai_model.clone(),
        settings.ai_enabled,
    )
}

#[test]
fn older_build_sees_the_same_service_and_the_running_model() {
    let mut saved = settings(serde_json::json!({
        "ai_provider": "codex", "ai_model": "gpt-6.3-astra", "ai_model_family": "sol",
        "ai_enabled": true, "ai_link_enabled": true,
        "ai_feature_sets": {
            "presend": { "provider": "claude-code", "model": "haiku", "family": "haiku", "effort": "low" },
            "tab_sweep": { "provider": "codex", "model": "gpt-6-luna", "effort": "low" }
        }
    }));
    write_compat_values(&mut saved, &listed(&["gpt-6.2-sol"]));
    assert_eq!(
        read_by_0_91_4(&saved),
        ("codex".to_string(), "gpt-6.2-sol".to_string(), true)
    );
}

#[test]
fn older_build_starts_with_ai_off_when_a_feature_uses_another_service() {
    for feature in [
        "reply_draft",
        "session_summary",
        "tab_naming",
        "tab_sweep",
        "tab_rearrange",
    ] {
        let mut saved = settings(serde_json::json!({
            "ai_provider": "codex", "ai_model": "gpt-6.3-astra", "ai_link_enabled": true,
            "ai_feature_sets": { feature: { "provider": "claude-code", "model": "haiku", "effort": "low" } }
        }));
        write_compat_values(&mut saved, &[]);
        assert!(!saved.ai_enabled, "{feature}");
        // 0.91.5 itself keeps running.
        assert!(link_enabled(&saved), "{feature}");

        // 0.91.4 saves only what it knows; upgrading again leaves AI off.
        let (provider, model, enabled) = read_by_0_91_4(&saved);
        let back = settings(serde_json::json!({
            "ai_provider": provider, "ai_model": model, "ai_enabled": enabled
        }));
        assert!(!link_enabled(&back), "{feature}");
    }
}

#[test]
fn a_switch_not_yet_saved_leaves_the_old_value_alone() {
    let mut saved = settings(serde_json::json!({ "ai_enabled": false }));
    write_compat_values(&mut saved, &[]);
    assert!(!saved.ai_enabled);
}

const FEATURES: [AiFeature; 6] = [
    AiFeature::ReplyDraft,
    AiFeature::Presend,
    AiFeature::SessionSummary,
    AiFeature::TabNaming,
    AiFeature::TabSweep,
    AiFeature::TabRearrange,
];

/// The screen resolves the same file in tests/unit/aiFeature.test.ts.
#[test]
fn each_feature_runs_the_set_the_screen_shows() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../tests/fixtures/ai_feature_sets.json")).unwrap();
    let listed: Vec<String> = serde_json::from_value(fixture["codexListed"].clone()).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let saved = settings(case["settings"].clone());
        for feature in FEATURES {
            let name = format!("{} {}", case["name"], feature.key());
            let got = feature_config_from(&saved, feature, &listed);
            let want = &case["expected"][feature.key()];
            let Some(got) = got else {
                assert!(want.is_null(), "{name}");
                continue;
            };
            assert_eq!(got.provider.as_storage(), want["provider"], "{name}");
            assert_eq!(got.model, want["model"], "{name}");
            assert_eq!(got.effort, want["effort"], "{name}");
            // What is shown is what reaches the command line, effort included.
            let args = got.args().join(" ");
            assert!(args.contains(&format!("--model {}", got.model)), "{name}: {args}");
            let effort = if got.provider == AiProvider::Codex {
                format!("model_reasoning_effort={}", got.effort)
            } else {
                format!("--effort {}", got.effort)
            };
            assert!(args.contains(&effort), "{name}: {args}");
        }
    }
}

#[test]
fn an_effort_that_is_no_plain_word_becomes_low() {
    for bad in ["", "-c", "high x", "HIGH", "low\nx"] {
        let set = AiConfig {
            effort: bad.into(),
            ..AiConfig::default()
        };
        assert_eq!(set.sanitized_effort(), DEFAULT_EFFORT, "{bad:?}");
    }
}

#[test]
fn a_refused_model_is_told_from_other_failures() {
    for said in [
        "There's an issue with the selected model (x). It may not exist or you may not have access to it.",
        "ERROR: {\"detail\":\"The 'x' model is not supported when using Codex with a ChatGPT account.\"}",
        "stream error: model_not_found",
        "The model `x` does not exist or you do not have access to it.",
        "API Error: 404 {\"type\":\"error\",\"error\":{\"type\":\"not_found_error\",\"message\":\"model: x\"}}",
        "Claude Opus is not available with the Claude Pro plan. If you have updated your subscription plan recently, run /logout and /login.",
        "x isn't included in your plan. See plans at https://claude.ai/upgrade or pick a different model",
    ] {
        assert!(model_rejected(said, "", ""), "{said}");
        assert!(model_rejected("", said, ""), "{said}");
    }
    assert!(!model_rejected("", "rate limit reached", ""));
    // A prompt that talks about such an error, echoed before the real one, is not it.
    let echoed = format!("model_not_found\n{}\nERROR: rate limit reached", "x".repeat(3_000));
    assert!(!model_rejected("", &echoed, ""));
}

#[test]
fn words_of_the_prompt_codex_repeats_are_not_its_error() {
    // Longer than the 200 characters the copy is found by, and with a newline at
    // the end that the copy may drop.
    let sent = format!("{}\nログに model_not_found と出たので直した\n", "会話の抜き書き。".repeat(40));
    let copied = sent.trim_end();
    let limited = format!("user\n{copied}\nERROR: rate limit reached");
    assert!(!model_rejected("", &limited, &sent));
    // Only the end of a long copy may be left.
    let kept = copied.char_indices().nth(30).map(|(at, _)| &copied[at..]).unwrap();
    assert!(!model_rejected("", &format!("{kept}\nERROR: stream disconnected"), &sent));
    let refused = format!("user\n{copied}\nERROR: The 'x' model is not supported when using Codex.");
    assert!(model_rejected("", &refused, &sent));
    // A CLI that repeats nothing is read as it is.
    assert!(model_rejected("", "stream error: model_not_found", &sent));
}
