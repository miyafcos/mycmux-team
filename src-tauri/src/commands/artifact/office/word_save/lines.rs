//! Match the editor's line markers to the last successful revision.

use super::{block_indices, original_indices, text, Block};
use std::collections::{BTreeMap, HashMap};

// Include empty lines in the bound on the number of candidate pairs.
const MAX_COMPARISONS: usize = 1_000_000;
type Row = (usize, Vec<char>);

pub(super) fn charge(budget: &mut usize, old: &[Row], new: &[Row]) -> bool {
    let size = |rows: &[Row]| rows.iter().map(|(_, s)| s.len().max(1)).sum::<usize>();
    let work = size(old).saturating_mul(size(new));
    let enough = work <= *budget;
    *budget = budget.saturating_sub(work);
    enough
}

// Preserve identical text first when formatting makes all HTML different.
pub(super) fn by_position(
    old: &[Row],
    new: &[Row],
    before: &[Block],
    after: &[Block],
    indices: &mut [Option<usize>],
    used: &mut [bool],
) {
    let mut positions = HashMap::<(bool, &[char]), Vec<usize>>::new();
    for (i, chars) in old.iter().rev() {
        positions
            .entry((before[*i].is_table(), chars))
            .or_default()
            .push(*i);
    }
    for (j, chars) in new {
        if let Some(i) = positions
            .get_mut(&(after[*j].is_table(), chars.as_slice()))
            .and_then(Vec::pop)
        {
            indices[*j] = Some(i);
            used[i] = true;
        }
    }
    for table in [false, true] {
        let remaining: Vec<_> = old
            .iter()
            .map(|r| r.0)
            .filter(|&i| !used[i] && before[i].is_table() == table)
            .collect();
        let mut remaining = remaining.into_iter();
        for (j, _) in new {
            if indices[*j].is_none() && after[*j].is_table() == table {
                if let Some(i) = remaining.next() {
                    indices[*j] = Some(i);
                    used[i] = true;
                }
            }
        }
    }
}

fn same_number(
    old: &[usize],
    new: &[usize],
    before: &[Block],
    after: &[Block],
    indices: &mut [Option<usize>],
    used: &mut [bool],
    budget: &mut usize,
) {
    if old.len() == 1 {
        for &j in new {
            indices[j] = Some(old[0]);
            used[old[0]] = true;
        }
        return;
    }
    if old.is_empty() || new.is_empty() {
        return;
    }
    // The same marker may already cover several paragraphs on disk.
    let a: Vec<_> = old.iter().map(|&i| before[i].html.as_str()).collect();
    let b: Vec<_> = new.iter().map(|&j| after[j].html.as_str()).collect();
    for (&j, prev) in new.iter().zip(original_indices(&a, &b).0) {
        if let Some(k) = prev {
            indices[j] = Some(old[k]);
            used[old[k]] = true;
        }
    }
    let chars = |i: usize, b: &[Block]| (i, b[i].node.text_contents().chars().collect());
    let left: Vec<Row> = old
        .iter()
        .filter(|&&i| !used[i])
        .map(|&i| chars(i, before))
        .collect();
    let right: Vec<Row> = new
        .iter()
        .filter(|&&j| indices[j].is_none())
        .map(|&j| chars(j, after))
        .collect();
    if charge(budget, &left, &right) {
        let mut pairs = Vec::new();
        for (i, a) in &left {
            for (j, b) in &right {
                pairs.push((
                    std::cmp::Reverse(text::matches(a, b).len()),
                    i.abs_diff(*j),
                    *i,
                    *j,
                ));
            }
        }
        pairs.sort_unstable();
        for (_, _, i, j) in pairs {
            if !used[i] && indices[j].is_none() {
                used[i] = true;
                indices[j] = Some(i);
            }
        }
    } else {
        by_position(&left, &right, before, after, indices, used);
    }
    // A longer suffix cannot take the leading position in a rejoined line.
    if let [j] = new {
        let Some(i) = indices[*j] else { return };
        let joined = after[*j].node.text_contents();
        let tail = before[i].node.text_contents();
        if let Some(&k) = old.iter().take_while(|&&k| k < i).find(|&&k| {
            let head = before[k].node.text_contents();
            !head.is_empty()
                && !tail.is_empty()
                && joined
                    .strip_prefix(&head)
                    .is_some_and(|s| s.contains(&tail))
        }) {
            indices[*j] = Some(k);
            used[i] = false;
            used[k] = true;
        }
        return;
    }
    // An unmatched copy came from Enter. It shares the original paragraph
    // with its neighbour, including when the insertion precedes that neighbour.
    let mut previous = new.iter().find_map(|&j| indices[j]);
    for &j in new {
        indices[j] = indices[j].or(previous);
        previous = indices[j];
    }
}

pub(super) struct Plan {
    pub indices: Vec<Option<usize>>,
    pub targets: Vec<Vec<usize>>,
    pub joined: Vec<Vec<usize>>,
    pub retained: Vec<bool>,
}

pub(super) fn plan(
    before: &[Block],
    after: &[Block],
    raw: &[&str],
    lines: Option<&[Option<usize>]>,
) -> Result<Plan, String> {
    let mut budget = MAX_COMPARISONS;
    let mut indices = vec![None; after.len()];
    let mut retained = vec![false; before.len()];
    if let Some(lines) = lines {
        let mut groups = BTreeMap::<_, (Vec<usize>, Vec<usize>)>::new();
        for (i, block) in before.iter().enumerate() {
            if let Some(n) = lines.get(i).copied().unwrap_or(Some(i)) {
                groups.entry((n, block.is_table())).or_default().0.push(i);
            }
        }
        for (j, block) in after.iter().enumerate() {
            if let Some(n) = block.line {
                groups.entry((n, block.is_table())).or_default().1.push(j);
            }
        }
        for (_, (old, new)) in groups {
            same_number(
                &old,
                &new,
                before,
                after,
                &mut indices,
                &mut retained,
                &mut budget,
            );
        }
        // A list keeps only its first marker, even when several original
        // paragraphs supplied the items. Keep their settings with their text.
        for j in 1..after.len() {
            if after[j].list_item && after[j].line.is_some() && after[j].line == after[j - 1].line {
                let Some(i) = indices[j - 1].map(|i| i + 1) else {
                    continue;
                };
                if i < before.len()
                    && !retained[i]
                    && !before[i].is_table()
                    && after[j]
                        .node
                        .text_contents()
                        .split_once(' ')
                        .is_some_and(|(_, s)| s == before[i].node.text_contents())
                {
                    indices[j] = Some(i);
                    retained[i] = true;
                }
            }
        }
    }
    // Only unmarked runs can fall back to the content matcher. Filter out
    // moved originals before matching within their two surrounding anchors.
    let (mut start, mut left) = (0, 0);
    while start < after.len() {
        if let Some(i) = indices[start] {
            left = i + 1;
            start += 1;
            continue;
        }
        if lines.is_some() && after[start].line.is_some() {
            start += 1;
            continue;
        }
        let end = (start..after.len())
            .find(|&j| indices[j].is_some() || (lines.is_some() && after[j].line.is_some()))
            .unwrap_or(after.len());
        let right = indices.get(end).copied().flatten().unwrap_or(before.len());
        if lines.is_none() {
            (indices, retained) = block_indices(before, after, raw, &mut budget)?;
        } else if left < right {
            let free: Vec<_> = (left..right).filter(|&i| !retained[i]).collect();
            let available: Vec<_> = free.iter().map(|&i| before[i].clone()).collect();
            let xml: Vec<_> = free.iter().map(|&i| raw[i]).collect();
            let (matches, _) = block_indices(&available, &after[start..end], &xml, &mut budget)?;
            for (j, index) in matches.into_iter().enumerate() {
                if let Some(k) = index {
                    indices[start + j] = Some(free[k]);
                    retained[free[k]] = true;
                }
            }
            // Clearing an unmarked paragraph must not discard a previous
            // save's settings. Assign empty leftovers after text matches.
            if free.len() == end - start {
                for (j, i) in (start..end).zip(free) {
                    if indices[j].is_none()
                        && !retained[i]
                        && !before[i].is_table()
                        && !after[j].is_table()
                        && after[j].node.text_contents().is_empty()
                    {
                        indices[j] = Some(i);
                        retained[i] = true;
                    }
                }
            }
        }
        start = end;
    }
    if lines.is_some() {
        for j in 0..after.len() {
            if indices[j].is_none()
                && after[j].line.is_none()
                && !after[j].is_table()
                && !(j > 0
                    && after[j - 1].format.style_id.is_some()
                    && after[j].format.style_id.is_none())
                && after[j].node.text_contents().is_empty()
                && after[j].node.select_first("img").is_err()
            {
                indices[j] = [j.wrapping_sub(1), j + 1]
                    .into_iter()
                    .filter_map(|k| indices.get(k).copied().flatten())
                    .find(|&i| !before[i].is_table());
            }
        }
    }
    let mut targets = vec![Vec::new(); before.len()];
    for (j, &index) in indices.iter().enumerate() {
        if let Some(i) = index {
            targets[i].push(j);
        }
    }
    let mut result = Plan {
        indices,
        targets,
        joined: vec![Vec::new(); before.len()],
        retained,
    };
    if lines.is_some() {
        result.find_joins(before, after, &mut budget);
    }
    Ok(result)
}

impl Plan {
    fn find_joins(&mut self, before: &[Block], after: &[Block], budget: &mut usize) {
        let mut i = 0;
        while i < before.len() {
            if self.targets[i].is_empty() || before[i].is_table() {
                i += 1;
                continue;
            }
            let end = (i + 1..before.len())
                .find(|&k| self.retained[k])
                .unwrap_or(before.len());
            if end == i + 1 {
                i = end;
                continue;
            }
            let old = before[i].node.text_contents();
            let new: String = self.targets[i]
                .iter()
                .map(|&j| after[j].node.text_contents())
                .collect();
            if new != old && !new.is_empty() {
                let mut added = if let Some(suffix) = new.strip_prefix(&old) {
                    suffix.to_owned()
                } else {
                    let a: Vec<_> = old.chars().collect();
                    let b: Vec<_> = new.chars().collect();
                    let work = a.len().saturating_mul(b.len());
                    if work > *budget {
                        new.clone()
                    } else {
                        *budget -= work;
                        let mut keep = vec![true; b.len()];
                        for (_, j) in text::matches(&a, &b) {
                            keep[j] = false;
                        }
                        b.into_iter()
                            .zip(keep)
                            .filter_map(|(c, added)| added.then_some(c))
                            .collect()
                    }
                };
                for (k, block) in before.iter().enumerate().take(end).skip(i + 1) {
                    if block.is_table() {
                        continue;
                    }
                    let other = block.node.text_contents();
                    if other.is_empty() {
                        continue;
                    }
                    // Selecting from one line start to the next transfers
                    // the surviving text to the deleted line's marker.
                    if new == other && self.joined[i].is_empty() {
                        self.targets[k] = std::mem::take(&mut self.targets[i]);
                        for &j in &self.targets[k] {
                            self.indices[j] = Some(k);
                        }
                        self.retained[i] = false;
                        self.retained[k] = true;
                        break;
                    }
                    if added.is_empty() {
                        continue;
                    }
                    // A cross-line selection may leave only the suffix.
                    if let Some(at) = added.find(&other) {
                        added.drain(..at + other.len());
                    } else if other.ends_with(&added) {
                        added.clear();
                    } else {
                        let a: Vec<_> = other.chars().collect();
                        let b: Vec<_> = added.chars().collect();
                        let work = a.len().saturating_mul(b.len());
                        if work > *budget {
                            continue;
                        }
                        *budget -= work;
                        let pairs = text::matches(&a, &b);
                        if pairs.is_empty() || pairs.len() * 2 < a.len().min(b.len()) {
                            continue;
                        }
                        added = b[pairs.last().unwrap().1 + 1..].iter().collect();
                    }
                    self.joined[i].push(k);
                    self.retained[k] = true;
                }
            }
            i = end;
        }
    }
}
