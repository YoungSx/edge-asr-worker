//! Supplement Symphonia 0.5's demuxer, which discards Matroska DiscardPadding.
//! Audio packet demuxing/lacing remains in Symphonia. This bounded metadata pass
//! associates signed nanosecond padding with the selected track's packet ordinal.
use std::collections::BTreeMap;

fn vint(bytes: &[u8], at: &mut usize, id: bool) -> Result<(u64, bool), i32> {
    let first = *bytes.get(*at).ok_or(-1)?;
    let width = first.leading_zeros() as usize + 1;
    if width > if id { 4 } else { 8 } {
        return Err(-1);
    }
    let mut value = u64::from(if id {
        first
    } else {
        first & (255u16 >> width) as u8
    });
    *at += 1;
    for _ in 1..width {
        value = (value << 8) | u64::from(*bytes.get(*at).ok_or(-1)?);
        *at += 1;
    }
    Ok((value, !id && value == (1u64 << (7 * width)) - 1))
}
fn element(bytes: &[u8], at: &mut usize, end: usize) -> Result<(u64, usize, bool), i32> {
    let (id, _) = vint(bytes, at, true)?;
    let (size, unknown) = vint(bytes, at, false)?;
    let stop = if unknown {
        end
    } else {
        at.checked_add(usize::try_from(size).map_err(|_| -1)?)
            .ok_or(-1)?
    };
    if stop > end || *at > stop {
        return Err(-1);
    }
    Ok((id, stop, unknown))
}
fn frames(block: &[u8], track: u32) -> Result<usize, i32> {
    let mut at = 0;
    let (number, unknown) = vint(block, &mut at, false)?;
    if unknown {
        return Err(-1);
    }
    if number != u64::from(track) {
        return Ok(0);
    }
    let flags = *block.get(at + 2).ok_or(-1)?;
    if flags & 6 == 0 {
        Ok(1)
    } else {
        Ok(usize::from(*block.get(at + 3).ok_or(-1)?) + 1)
    }
}
pub fn padding(bytes: &[u8], track: u32) -> Result<BTreeMap<usize, i64>, i32> {
    let mut out = BTreeMap::new();
    let mut at = 0;
    let mut packet = 0usize;
    // Only descend into Segment/Cluster. Unknown-size clusters are flattened;
    // subsequent cluster headers are siblings in the same bounded byte stream.
    let mut ends = vec![bytes.len()];
    while at < bytes.len() {
        while ends.last().is_some_and(|end| at == *end) {
            ends.pop();
        }
        let end = *ends.last().ok_or(-1)?;
        let (id, stop, unknown) = element(bytes, &mut at, end)?;
        match id {
            0x18538067 | 0x1f43b675 => {
                if !unknown {
                    ends.push(stop);
                }
                if ends.len() > 4 {
                    return Err(-1);
                }
            }
            0xa3 => {
                packet += frames(&bytes[at..stop], track)?;
                at = stop;
            }
            0xa0 => {
                if unknown {
                    return Err(-1);
                }
                let mut block = None;
                let mut nanos = None;
                while at < stop {
                    let (child, child_end, unknown) = element(bytes, &mut at, stop)?;
                    if unknown {
                        return Err(-1);
                    }
                    match child {
                        0xa1 => {
                            if block.is_some() {
                                return Err(-1);
                            }
                            block = Some(&bytes[at..child_end]);
                        }
                        0x75a2 => {
                            if child_end == at || child_end - at > 8 || nanos.is_some() {
                                return Err(-1);
                            }
                            let mut value = if bytes[at] & 128 != 0 { -1i64 } else { 0 };
                            for byte in &bytes[at..child_end] {
                                value = (value << 8) | i64::from(*byte);
                            }
                            nanos = Some(value);
                        }
                        _ => {}
                    }
                    at = child_end;
                }
                let count = frames(block.ok_or(-1)?, track)?;
                if count > 0 {
                    if let Some(nanos) = nanos {
                        // Padding beyond one legal Opus packet is rejected, not concealed.
                        if nanos.unsigned_abs() > 120_000_000 {
                            return Err(-1);
                        }
                        let samples = (nanos as f64 * 48000. / 1_000_000_000.).round() as i64;
                        out.insert(
                            if samples < 0 {
                                packet
                            } else {
                                packet + count - 1
                            },
                            samples,
                        );
                    }
                    packet += count;
                }
            }
            _ => {
                if unknown {
                    return Err(-1);
                }
                at = stop;
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_truncated_and_overflowing_elements() {
        for bytes in [&[0u8][..], &[0xa3, 0x88, 0][..], &[0x75, 0xa2, 0xff][..]] {
            assert!(padding(bytes, 1).is_err());
        }
    }
    #[test]
    fn maps_signed_discard_padding_to_selected_packet() {
        // BlockGroup: Block(track=1,time=0,flags=0,payload=0), DiscardPadding=1ms.
        let bytes = [
            0xa0, 0x8d, 0xa1, 0x85, 0x81, 0, 0, 0, 0, 0x75, 0xa2, 0x83, 0x0f, 0x42, 0x40, 0xec,
            0x80,
        ];
        assert_eq!(padding(&bytes, 1).unwrap().get(&0), Some(&48));
        assert!(padding(&bytes, 2).unwrap().is_empty());
    }
}
