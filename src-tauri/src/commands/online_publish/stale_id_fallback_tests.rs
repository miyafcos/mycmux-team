    use super::*;
    use tempfile::tempdir;

    #[test]
    fn locate_rejects_a_missing_requested_id_even_when_another_transcript_exists() {
        let temp = tempdir().unwrap();
        let projects = temp.path();
        let project_dir = projects.join(sanitize_project_dir("C:/work/demo"));
        fs::create_dir_all(&project_dir).unwrap();
        fs::write(project_dir.join("real-session.jsonl"), "{}\n").unwrap();

        let error = crate::agent_transcript::locate_claude_transcript(
            projects, "C:/work/demo", Some("ghost-session"),
        ).unwrap_err();
        assert!(error.contains("Session transcript ghost-session.jsonl not found"));
    }

    #[test]
    fn locate_still_errors_when_no_transcript_exists_at_all() {
        let temp = tempdir().unwrap();
        let projects = temp.path();
        fs::create_dir_all(projects.join(sanitize_project_dir("C:/work/empty"))).unwrap();

        let result = crate::agent_transcript::locate_claude_transcript(projects, "C:/work/empty", Some("ghost-session"));
        assert!(result.is_err());
    }
