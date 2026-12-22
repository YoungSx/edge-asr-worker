//! Reject truncated/corrupt Ogg pages before a demuxer can conceal them as EOF.
pub fn validate(bytes: &[u8]) -> Result<(), i32> {
    let mut at = 0usize;
    let mut serial = None;
    let mut sequence = 0u32;
    let mut continued = false;
    let mut ended = false;
    while at < bytes.len() {
        if ended || bytes.len() - at < 27 || &bytes[at..at + 4] != b"OggS" || bytes[at + 4] != 0 {
            return Err(-1);
        }
        let flags = bytes[at + 5];
        if flags & !7 != 0 || (flags & 1 != 0) != continued {
            return Err(-1);
        }
        let stream = u32::from_le_bytes(bytes[at + 14..at + 18].try_into().map_err(|_| -1)?);
        let number = u32::from_le_bytes(bytes[at + 18..at + 22].try_into().map_err(|_| -1)?);
        if let Some(expected) = serial {
            if stream != expected || number != sequence || flags & 2 != 0 {
                return Err(-1);
            }
        } else {
            if flags & 2 == 0 || number != 0 {
                return Err(-1);
            }
            serial = Some(stream);
        }
        sequence = number.wrapping_add(1);
        let n = usize::from(bytes[at + 26]);
        let header = at + 27 + n;
        if header > bytes.len() {
            return Err(-1);
        }
        let size: usize = bytes[at + 27..header].iter().map(|b| usize::from(*b)).sum();
        let end = header.checked_add(size).ok_or(-1)?;
        if end > bytes.len() {
            return Err(-1);
        }
        let expected = u32::from_le_bytes(bytes[at + 22..at + 26].try_into().map_err(|_| -1)?);
        let mut crc = 0u32;
        for (i, byte) in bytes[at..end].iter().enumerate() {
            crc ^= u32::from(if (22..26).contains(&i) { 0 } else { *byte }) << 24;
            for _ in 0..8 {
                crc = (crc << 1) ^ if crc & 0x80000000 != 0 { 0x04c11db7 } else { 0 };
            }
        }
        if crc != expected {
            return Err(-1);
        }
        continued = n > 0 && bytes[header - 1] == 255;
        ended = flags & 4 != 0;
        at = end;
    }
    if serial.is_none() || !ended || continued {
        Err(-1)
    } else {
        Ok(())
    }
}
