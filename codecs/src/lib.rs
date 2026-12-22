//! Bounded, self-hosted decoding. No filesystem, threads, or network imports.
mod ogg;
mod webm;
use std::io::Cursor;
use symphonia::core::{
    audio::SampleBuffer,
    codecs::{DecoderOptions, CODEC_TYPE_OPUS},
    errors::Error,
    formats::FormatOptions,
    io::MediaSourceStream,
    meta::MetadataOptions,
    probe::Hint,
};

#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn alloc(size: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(size);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}
#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub unsafe extern "C" fn free(ptr: *mut u8, size: usize) {
    drop(Vec::from_raw_parts(ptr, 0, size));
}
static mut OUTPUT: Vec<f32> = Vec::new();
#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn output_ptr() -> *const f32 {
    unsafe { (&*std::ptr::addr_of!(OUTPUT)).as_ptr() }
}
#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn clear() {
    unsafe {
        *std::ptr::addr_of_mut!(OUTPUT) = Vec::new();
    }
}

struct Resampler {
    rate: u32,
    samples: Vec<f32>,
    base: usize,
    total: usize,
    next: usize,
    out: Vec<f32>,
    max: usize,
}
impl Resampler {
    fn new(rate: u32, max: usize) -> Self {
        Self {
            rate,
            samples: Vec::new(),
            base: 0,
            total: 0,
            next: 0,
            out: Vec::new(),
            max,
        }
    }
    fn push(&mut self, x: &[f32], final_: bool) -> Result<(), ()> {
        self.samples.extend_from_slice(x);
        self.total += x.len();
        let ratio = self.rate as f64 / 16000.;
        let cutoff = (16000. / self.rate as f64).min(1.) * 0.94;
        while (self.next as f64 * ratio + 16.) < self.total as f64
            || (final_ && self.next as f64 * ratio < self.total as f64)
        {
            if self.out.len() >= self.max {
                return Err(());
            }
            let center = self.next as f64 * ratio;
            let floor = center.floor() as isize;
            let mut sum = 0.;
            let mut weight = 0.;
            for i in -15..=16 {
                let at = floor + i;
                let distance = center - at as f64;
                let sinc = if distance.abs() < 1e-10 {
                    cutoff
                } else {
                    (std::f64::consts::PI * distance * cutoff).sin()
                        / (std::f64::consts::PI * distance)
                };
                let w = sinc * (0.5 + 0.5 * (std::f64::consts::PI * distance / 16.).cos());
                let index = at.max(0).min(self.total as isize - 1) as usize;
                sum += self.samples[index - self.base] as f64 * w;
                weight += w;
            }
            self.out.push((sum / weight) as f32);
            self.next += 1;
        }
        let keep = (self.next as f64 * ratio).floor().max(0.) as usize;
        let discard = keep
            .saturating_sub(16)
            .min(self.total)
            .saturating_sub(self.base);
        if discard > 0 {
            self.samples.drain(..discard);
            self.base += discard;
        }
        Ok(())
    }
}
fn mp4_delay(bytes: &[u8]) -> usize {
    fn boxes(data: &[u8], depth: usize) -> Option<usize> {
        if depth > 5 {
            return None;
        }
        let mut at = 0;
        while at + 8 <= data.len() {
            let size = u32::from_be_bytes(data[at..at + 4].try_into().ok()?) as usize;
            if size < 8 || size > data.len() - at {
                break;
            }
            let name = &data[at + 4..at + 8];
            let body = &data[at + 8..at + size];
            if name == b"elst"
                && body.len() >= 20
                && u32::from_be_bytes(body[4..8].try_into().ok()?) == 1
            {
                let media = if body[0] == 0 {
                    i32::from_be_bytes(body[12..16].try_into().ok()?) as i64
                } else if body[0] == 1 && body.len() >= 28 {
                    i64::from_be_bytes(body[16..24].try_into().ok()?)
                } else {
                    return None;
                };
                if (0..=8192).contains(&media) {
                    return Some(media as usize);
                }
            }
            if [b"moov", b"trak", b"edts"].contains(&name.try_into().ok()?) {
                if let Some(n) = boxes(body, depth + 1) {
                    return Some(n);
                }
            }
            at += size;
        }
        None
    }
    boxes(bytes, 0).unwrap_or(0)
}
fn decode_inner(bytes: &[u8], max: usize) -> Result<Vec<f32>, i32> {
    if bytes.starts_with(b"OggS") {
        ogg::validate(bytes)?;
    }
    let mss = MediaSourceStream::new(Box::new(Cursor::new(bytes.to_vec())), Default::default());
    let mut format = symphonia::default::get_probe()
        .format(
            &Hint::new(),
            mss,
            &FormatOptions {
                enable_gapless: true,
                ..FormatOptions::default()
            },
            &MetadataOptions::default(),
        )
        .map_err(|_| -1)?
        .format;
    let track = format.default_track().ok_or(-1)?;
    let id = track.id;
    let opus = track.codec_params.codec == CODEC_TYPE_OPUS;
    let channels = track
        .codec_params
        .channels
        .map(|c| c.count())
        .or_else(|| {
            track
                .codec_params
                .channel_layout
                .map(|l| l.into_channels().count())
        })
        .unwrap_or(0);
    let head = track.codec_params.extra_data.as_deref().unwrap_or(&[]);
    if opus
        && (head.len() < 19
            || &head[..8] != b"OpusHead"
            || head[8] > 15
            || head[18] != 0
            || !(1..=2).contains(&channels)
            || usize::from(head[9]) != channels)
    {
        return Err(-3);
    }
    let mut opus_decoder = if opus {
        Some(opus_rs::OpusDecoder::new(48000, channels).map_err(|_| -1)?)
    } else {
        None
    };
    let mut decoder = if opus {
        None
    } else {
        Some(
            symphonia::default::get_codecs()
                .make(&track.codec_params, &DecoderOptions::default())
                .map_err(|_| -1)?,
        )
    };
    let webm_padding = if opus && bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        webm::padding(bytes, id)?
    } else {
        Default::default()
    };
    let mut opus_packet = 0;
    let mut opus_skip = if opus {
        u16::from_le_bytes([head[10], head[11]]) as usize
    } else {
        0
    };
    let gain = if opus {
        10f32.powf(i16::from_le_bytes([head[16], head[17]]) as f32 / (256. * 20.))
    } else {
        1.
    };
    let mut opus_pcm = if opus {
        vec![0f32; 5760 * channels]
    } else {
        Vec::new()
    };
    let mut resampler: Option<Resampler> = None;
    let mut source_frames = 0usize;
    let mut leading = mp4_delay(bytes);
    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(_) => return Err(-1),
        };
        if packet.track_id() != id {
            continue;
        }
        if let Some(decoder) = opus_decoder.as_mut() {
            if packet.data.is_empty() {
                return Err(-1);
            }
            let frames = decoder
                .decode(&packet.data, 5760, &mut opus_pcm)
                .map_err(|_| -1)?;
            source_frames += frames;
            if source_frames > (max * 3) + 5760 {
                return Err(-2);
            }
            let skip = opus_skip.min(frames);
            opus_skip -= skip;
            let padding = *webm_padding.get(&opus_packet).unwrap_or(&0);
            opus_packet += 1;
            let start = skip.max(packet.trim_start as usize).max(if padding < 0 {
                (-padding) as usize
            } else {
                0
            });
            let end = frames
                .checked_sub((packet.trim_end as usize).max(if padding > 0 {
                    padding as usize
                } else {
                    0
                }))
                .ok_or(-1)?;
            if start > end {
                return Err(-1);
            }
            let mono: Vec<f32> = opus_pcm[start * channels..end * channels]
                .chunks_exact(channels)
                .map(|f| f.iter().sum::<f32>() * gain / channels as f32)
                .collect();
            let r = resampler.get_or_insert_with(|| Resampler::new(48000, max));
            r.push(&mono, false).map_err(|_| -2)?;
            continue;
        }
        let audio = decoder
            .as_mut()
            .ok_or(-1)?
            .decode(&packet)
            .map_err(|_| -1)?;
        let spec = *audio.spec();
        let channels = spec.channels.count();
        if spec.rate < 8000 || spec.rate > 96000 || channels == 0 || channels > 2 {
            return Err(-3);
        }
        if resampler.as_ref().is_some_and(|r| r.rate != spec.rate) {
            return Err(-3);
        }
        source_frames += audio.frames();
        if source_frames as f64 / spec.rate as f64 > max as f64 / 16000. + 0.2 {
            return Err(-2);
        }
        let mut buffer = SampleBuffer::<f32>::new(audio.capacity() as u64, spec);
        buffer.copy_interleaved_ref(audio);
        let skip = leading.min(buffer.samples().len() / channels);
        leading -= skip;
        let mono: Vec<f32> = buffer.samples()[skip * channels..]
            .chunks_exact(channels)
            .map(|f| f.iter().sum::<f32>() / channels as f32)
            .collect();
        let r = resampler.get_or_insert_with(|| Resampler::new(spec.rate, max));
        r.push(&mono, false).map_err(|_| -2)?;
    }
    let mut r = resampler.ok_or(-1)?;
    r.push(&[], true).map_err(|_| -2)?;
    if r.out.is_empty() {
        return Err(-1);
    }
    Ok(r.out)
}
#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub unsafe extern "C" fn decode(ptr: *const u8, size: usize, max_samples: usize) -> i32 {
    clear();
    match decode_inner(std::slice::from_raw_parts(ptr, size), max_samples) {
        Ok(out) => {
            let length = out.len() as i32;
            *std::ptr::addr_of_mut!(OUTPUT) = out;
            length
        }
        Err(code) => code,
    }
}
