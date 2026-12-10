// Rust compiles both the actual handler and the independent command metadata
// from the same token group in lib.rs; the build lexer does not supply metadata.
macro_rules! app_commands {
    ($($command:path),* $(,)?) => {
        #[doc(hidden)]
        pub const REGISTERED_APP_COMMAND_PATHS: &[&str] = &[$(stringify!($command)),*];
        fn app_handler_for(
            registered_paths: &'static [&'static str],
        ) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
            ipc_caller::guard_app_handler(tauri::generate_handler![$($command),*], registered_paths)
        }
        #[cfg(feature = "e2e")]
        fn legacy_app_handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
            app_handler_for(&REGISTERED_APP_COMMAND_PATHS[..318])
        }
        fn app_handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
            app_handler_for(REGISTERED_APP_COMMAND_PATHS)
        }
    };
}
