//! Lane assignment for the commit graph.
//!
//! Input is a list of nodes in display order where every child appears before
//! its parents (`git log --date-order`). Each row gets a column plus the line
//! segments to draw inside it:
//!
//! * `through` — a lane that passes straight through the row,
//! * `ins`     — a lane arriving from the top of the row into the node,
//! * `outs`    — a line leaving the node toward the bottom of a lane.
//!
//! Segments are `[lane, color]` pairs. A lane keeps its colour for its whole
//! life, and first parents inherit their child's lane, so a branch reads as
//! one continuous coloured line.

use serde::Serialize;

pub struct Node<'a> {
    pub id: &'a str,
    pub parents: Vec<&'a str>,
}

#[derive(Serialize, Debug, Clone, Default, PartialEq)]
pub struct Layout {
    pub col: u32,
    pub color: u32,
    pub through: Vec<[u32; 2]>,
    pub ins: Vec<[u32; 2]>,
    pub outs: Vec<[u32; 2]>,
}

struct Lane<'a> {
    awaiting: &'a str,
    color: u32,
}

fn free_slot(lanes: &[Option<Lane>]) -> usize {
    lanes.iter().position(Option::is_none).unwrap_or(lanes.len())
}

fn put<'a>(lanes: &mut Vec<Option<Lane<'a>>>, slot: usize, lane: Lane<'a>) {
    if slot == lanes.len() {
        lanes.push(Some(lane));
    } else {
        lanes[slot] = Some(lane);
    }
}

/// Returns one layout per node and the widest lane count seen.
pub fn layout(nodes: &[Node]) -> (Vec<Layout>, u32) {
    let mut lanes: Vec<Option<Lane>> = Vec::new();
    let mut next_color = 0u32;
    let mut rows = Vec::with_capacity(nodes.len());
    let mut max_lanes = 0usize;

    for node in nodes {
        let mut ins = Vec::new();
        let mut through = Vec::new();
        for (i, lane) in lanes.iter().enumerate() {
            if let Some(lane) = lane {
                if lane.awaiting == node.id {
                    ins.push([i as u32, lane.color]);
                } else {
                    through.push([i as u32, lane.color]);
                }
            }
        }

        // A commit sits on the leftmost lane waiting for it; a tip opens a new lane.
        let (col, color) = match ins.first() {
            Some(first) => (first[0] as usize, first[1]),
            None => {
                let c = next_color;
                next_color += 1;
                (free_slot(&lanes), c)
            }
        };
        for seg in &ins {
            lanes[seg[0] as usize] = None;
        }

        let mut outs = Vec::new();
        for (pi, parent) in node.parents.iter().enumerate() {
            if pi == 0 {
                put(&mut lanes, col, Lane { awaiting: parent, color });
                outs.push([col as u32, color]);
                continue;
            }
            let existing = lanes
                .iter()
                .position(|l| l.as_ref().is_some_and(|l| l.awaiting == *parent));
            let (slot, c) = match existing {
                Some(slot) => (slot, lanes[slot].as_ref().unwrap().color),
                None => {
                    let slot = free_slot(&lanes);
                    let c = next_color;
                    next_color += 1;
                    put(&mut lanes, slot, Lane { awaiting: parent, color: c });
                    (slot, c)
                }
            };
            if !outs.iter().any(|o: &[u32; 2]| o[0] == slot as u32) {
                outs.push([slot as u32, c]);
            }
        }

        max_lanes = max_lanes.max(lanes.len()).max(col + 1);
        while matches!(lanes.last(), Some(None)) {
            lanes.pop();
        }
        rows.push(Layout { col: col as u32, color, through, ins, outs });
    }
    (rows, max_lanes as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(spec: &[(&str, &[&str])]) -> Vec<Layout> {
        let nodes: Vec<Node> =
            spec.iter().map(|(id, p)| Node { id, parents: p.to_vec() }).collect();
        let (rows, _) = layout(&nodes);
        assert_continuous(&rows);
        rows
    }

    /// Every line leaving the bottom of a row must be picked up at the top of
    /// the next one, and vice versa: no orphaned or teleporting lanes.
    pub fn assert_continuous(rows: &[Layout]) {
        for pair in rows.windows(2) {
            let mut bottom: Vec<[u32; 2]> =
                pair[0].through.iter().chain(pair[0].outs.iter()).copied().collect();
            let mut top: Vec<[u32; 2]> =
                pair[1].through.iter().chain(pair[1].ins.iter()).copied().collect();
            bottom.sort();
            bottom.dedup();
            top.sort();
            top.dedup();
            assert_eq!(bottom, top, "lanes must line up between adjacent rows");
        }
        if let Some(first) = rows.first() {
            assert!(first.through.is_empty() && first.ins.is_empty());
        }
    }

    #[test]
    fn linear_history_stays_in_one_lane() {
        let rows = run(&[("c", &["b"]), ("b", &["a"]), ("a", &[])]);
        assert!(rows.iter().all(|r| r.col == 0 && r.color == 0));
        assert!(rows[2].outs.is_empty());
    }

    #[test]
    fn merge_opens_and_closes_a_side_lane() {
        // m merges f into main: m -> (b, f), f -> a, b -> a
        let rows = run(&[("m", &["b", "f"]), ("f", &["a"]), ("b", &["a"]), ("a", &[])]);
        assert_eq!(rows[0].col, 0);
        assert_eq!(rows[0].outs, vec![[0, 0], [1, 1]]);
        assert_eq!(rows[1].col, 1); // f on the side lane
        assert_eq!(rows[2].col, 0); // b back on the main lane
        assert_eq!(rows[3].col, 0);
        assert_eq!(rows[3].ins, vec![[0, 0], [1, 1]]); // both lanes converge on a
    }

    #[test]
    fn diverged_tips_get_separate_lanes_and_colors() {
        let rows = run(&[("x", &["a"]), ("y", &["a"]), ("a", &[])]);
        assert_eq!((rows[0].col, rows[1].col), (0, 1));
        assert_ne!(rows[0].color, rows[1].color);
        assert_eq!(rows[2].col, 0);
    }

    #[test]
    fn freed_lanes_are_reused() {
        let rows = run(&[
            ("x", &["a"]),
            ("y", &["a"]),
            ("a", &["r"]),
            ("z", &["r"]),
            ("r", &[]),
        ]);
        assert_eq!(rows[3].col, 1); // z reuses the lane y freed
    }

    #[test]
    fn parents_outside_the_loaded_window_keep_their_lane() {
        let rows = run(&[("b", &["a"]), ("c", &["missing"]), ("a", &[])]);
        assert_eq!(rows[2].through, vec![[1, 1]]);
    }
}

/// True when every line leaving the bottom of a row is picked up at the top of
/// the next one. Exposed for integration tests against real repositories.
pub fn is_continuous(rows: &[&Layout]) -> bool {
    rows.windows(2).all(|pair| {
        let mut bottom: Vec<[u32; 2]> =
            pair[0].through.iter().chain(pair[0].outs.iter()).copied().collect();
        let mut top: Vec<[u32; 2]> =
            pair[1].through.iter().chain(pair[1].ins.iter()).copied().collect();
        bottom.sort();
        bottom.dedup();
        top.sort();
        top.dedup();
        bottom == top
    })
}
