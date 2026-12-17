//! Each session takes two ports from a fixed range: no clashes with whatever else uses 8080, room
//! for several sessions on one machine, and a single firewall rule to open. Which two is decided by
//! the show, so its sessions come back at the same address: a browser keeps storage (such as a
//! crew member's device notes from a rehearsal) per address *and port*.

use tokio::net::TcpListener;

pub const DEFAULT_RANGE: PortRange = PortRange { from: 47100, to: 47199 };
const ENV: &str = "SHOWFLOW_SESSION_PORTS";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PortRange {
    pub from: u16,
    pub to: u16,
}

impl PortRange {
    /// `"47100-47199"`; needs at least two ports.
    pub fn parse(value: &str) -> Option<Self> {
        let (from, to) = value.split_once('-')?;
        let (from, to) = (from.trim().parse().ok()?, to.trim().parse().ok()?);
        (from > 0 && to > from).then_some(Self { from, to })
    }

    pub fn from_env() -> Self {
        match std::env::var(ENV) {
            Ok(value) => Self::parse(&value).unwrap_or_else(|| {
                eprintln!("Ignoring {ENV}={value:?}: expected <from>-<to>");
                DEFAULT_RANGE
            }),
            Err(_) => DEFAULT_RANGE,
        }
    }

    /// Every port of the range, starting at a place that depends only on `seed`.
    fn ordered_for(self, seed: &str) -> Vec<u16> {
        // FNV-1a: stable across builds, unlike the standard library's hasher.
        let hash = seed.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, byte| (h ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3));
        let mut ports: Vec<u16> = (self.from..=self.to).collect();
        let start = (hash % ports.len() as u64) as usize;
        ports.rotate_left(start);
        ports
    }
}

/// Binds two free ports from the range, preferring the ones `seed` (the show) always gets. A port is only "taken" if binding it actually fails, and
/// both are held before this returns, so nothing can grab them in between.
pub async fn bind_two(range: PortRange, seed: &str) -> Result<(TcpListener, TcpListener), String> {
    let mut bound = Vec::with_capacity(2);
    for port in range.ordered_for(seed) {
        if let Ok(listener) = TcpListener::bind(("0.0.0.0", port)).await {
            bound.push(listener);
            if bound.len() == 2 {
                break;
            }
        }
    }
    match (bound.pop(), bound.pop()) {
        (Some(second), Some(first)) => Ok((first, second)),
        _ => Err(format!(
            "No two free ports between {} and {}. Stop another session or set {ENV}.",
            range.from, range.to
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A range nothing else uses, distinct per test so parallel tests do not collide.
    fn range(from: u16, count: u16) -> PortRange {
        PortRange { from, to: from + count - 1 }
    }

    #[test]
    fn parses_a_range_and_rejects_nonsense() {
        assert_eq!(PortRange::parse("47100-47199"), Some(DEFAULT_RANGE));
        assert_eq!(PortRange::parse(" 5000 - 5001 "), Some(PortRange { from: 5000, to: 5001 }));
        for bad in ["", "5000", "5000-5000", "5001-5000", "0-10", "a-b", "70000-70010"] {
            assert_eq!(PortRange::parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_show_always_asks_for_the_same_ports_first() {
        let all: Vec<u16> = (47100..=47199).collect();
        let first = DEFAULT_RANGE.ordered_for("show-1");
        assert_eq!(DEFAULT_RANGE.ordered_for("show-1"), first);
        assert_ne!(DEFAULT_RANGE.ordered_for("show-2")[0], first[0], "different shows start elsewhere");
        let mut sorted = first;
        sorted.sort_unstable();
        assert_eq!(sorted, all, "and every port can still be used");
    }

    #[tokio::test]
    async fn binds_two_ports_inside_the_range_skipping_taken_ones() {
        let range = range(47300, 6);
        let taken = TcpListener::bind(("0.0.0.0", 47302)).await.unwrap();
        for _ in 0..10 {
            let (a, b) = bind_two(range, "show").await.unwrap();
            let ports = [a.local_addr().unwrap().port(), b.local_addr().unwrap().port()];
            assert_ne!(ports[0], ports[1]);
            assert!(ports.iter().all(|p| (range.from..=range.to).contains(p) && *p != 47302), "{ports:?}");
        }
        drop(taken);
    }

    #[tokio::test]
    async fn a_full_range_gives_a_clear_error() {
        let range = range(47310, 3);
        let _a = TcpListener::bind(("0.0.0.0", 47310)).await.unwrap();
        let _b = TcpListener::bind(("0.0.0.0", 47311)).await.unwrap();
        let error = bind_two(range, "show").await.unwrap_err();
        assert!(error.contains("47310") && error.contains("47312") && error.contains(ENV), "{error}");
    }
}
