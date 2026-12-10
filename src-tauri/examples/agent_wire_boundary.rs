#[cfg(feature = "e2e")]
fn main() { mycmux_lib::agent_wire_probe::run(); }

#[cfg(not(feature = "e2e"))]
fn main() { panic!("the isolated IPC fixture requires the existing e2e feature"); }
