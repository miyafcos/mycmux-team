// Count requests at the single live reader. A snapshot, another window or
// another parser can reproduce a reply, but cannot issue another request.
#[derive(Default)]
pub(super) struct LiveQueries {
    lead: u8,
    csi: Option<Csi>,
    queried: bool,
    pending: [u64; 5],
}

#[derive(Default)]
struct Csi {
    prefix: u8,
    first: u8,
    more: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Query {
    Primary,
    Secondary,
    Status,
    Cursor,
    PrivateCursor,
}

impl LiveQueries {
    pub(super) fn observe(&mut self, data: &[u8], conpty: bool, mut send: impl FnMut(&[u8]) -> bool) {
        if self.lead == 0 && self.csi.is_none() && !data.contains(&0x1b) && !data.contains(&0xc2) {
            return;
        }
        for &byte in data {
            let Some(query) = self.parse(byte) else { continue };
            let first = !self.queried;
            self.queried = true;
            // ConPTY waits for DA1 before the shell takes over input. The
            // renderer may still be loading, hidden or replaying saved output.
            if conpty && first && query == Query::Primary && send(b"\x1b[?1;2c") {
                continue;
            }
            self.pending[query as usize] += 1;
        }
    }

    // Only called for validated automatic replies. A key can have the
    // same bytes as a cursor report. Consume a request only on acceptance.
    pub(super) fn reply(&mut self, data: &[u8], send: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        let query = match data {
            b"\x1b[0n" => Query::Status,
            [0x1b, b'[', b'?', .., b'c'] => Query::Primary,
            [0x1b, b'[', b'>', .., b'c'] => Query::Secondary,
            [0x1b, b'[', b'?', .., b'R'] => Query::PrivateCursor,
            [0x1b, b'[', .., b'R'] => Query::Cursor,
            _ => return send(),
        };
        let pending = &mut self.pending[query as usize];
        if *pending != 0 {
            send()?;
            *pending -= 1;
        }
        Ok(())
    }

    // Recognize the same DA and DSR requests as xterm, including a CSI
    // split across reads. Never retain any printable terminal content.
    fn parse(&mut self, byte: u8) -> Option<Query> {
        let lead = std::mem::take(&mut self.lead);
        if matches!(byte, 0x1b | 0xc2) {
            self.lead = byte;
            self.csi = None;
        } else if matches!((lead, byte), (0x1b, b'[') | (0xc2, 0x9b)) {
            self.csi = Some(Csi::default());
        } else if let Some(mut csi) = self.csi.take() {
            match byte {
                b'?' | b'>' if csi.prefix == 0 && csi.first == 0 && !csi.more => csi.prefix = byte,
                b'0'..=b'9' if !csi.more => {
                    csi.first = csi.first.saturating_mul(10).saturating_add(byte - b'0');
                }
                b';' | b':' | b'0'..=b'9' => csi.more = true,
                0x00..=0x17 | 0x19 | 0x1c..=0x1f | 0x7f => {}
                _ => return match (csi.prefix, csi.first, byte) {
                    (0, 0, b'c') => Some(Query::Primary),
                    (b'>', 0, b'c') => Some(Query::Secondary),
                    (0, 5, b'n') => Some(Query::Status),
                    (0, 6, b'n') => Some(Query::Cursor),
                    (b'?', 6, b'n') => Some(Query::PrivateCursor),
                    _ => None,
                },
            }
            self.csi = Some(csi);
        }
        None
    }
}
