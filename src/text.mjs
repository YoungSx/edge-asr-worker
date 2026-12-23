import { ApiError } from './errors.mjs';
import { parseVadConfig } from './vad.mjs';
import { resolveModel, validateModelLanguage, unsupportedCapability } from './capabilities.mjs';

export function parseOptions(values) {
  const selected = resolveModel(values.model);
  validateModelLanguage(selected, values.language);
  const format = values.response_format ?? 'json';
  if (!['json', 'text', 'verbose_json', 'srt', 'vtt'].includes(format))
    throw new ApiError(400, 'Unsupported response_format.', 'invalid_parameter', 'response_format');
  if (
    selected.capabilities.response_formats &&
    !selected.capabilities.response_formats.includes(format)
  )
    throw unsupportedCapability(
      `response_format=${format} is unavailable for ${selected.id}.`,
      'response_format',
    );
  const boolean = (name, fallback) => {
    const value = values[name];
    if (value === undefined || value === null || value === 'null') return fallback;
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw new ApiError(400, `${name} must be true or false.`, 'invalid_parameter', name);
  };
  const stream = boolean('stream', false);
  if (stream && selected.capabilities.streaming === false)
    throw unsupportedCapability(
      'Streaming file transcription is unavailable for this model.',
      'stream',
    );
  const include = values.include ?? [];
  if (!Array.isArray(include) || include.length > 1 || include.some((v) => v !== 'logprobs'))
    throw new ApiError(400, 'Use include=["logprobs"].', 'invalid_parameter', 'include');
  if (include.length && format !== 'json')
    throw new ApiError(
      400,
      'Log probabilities require response_format=json.',
      'invalid_parameter',
      'response_format',
    );
  if (include.length && selected.capabilities.logprobs === false)
    throw unsupportedCapability('Log probabilities are unavailable for this model.', 'include');
  const streamFormat = values.stream_format ?? (stream ? 'openai' : 'legacy');
  if (!['legacy', 'openai'].includes(streamFormat))
    throw new ApiError(
      400,
      'Use legacy or openai stream_format.',
      'invalid_parameter',
      'stream_format',
    );
  if (values.stream_format !== undefined && !stream)
    throw new ApiError(
      400,
      'stream_format requires stream=true.',
      'invalid_parameter',
      'stream_format',
    );
  if (streamFormat === 'openai' && format !== 'json')
    throw new ApiError(
      400,
      'OpenAI SSE requires response_format=json.',
      'invalid_parameter',
      'response_format',
    );
  const timestampGranularities = values.timestamp_granularities;
  if (
    timestampGranularities !== undefined &&
    (!Array.isArray(timestampGranularities) ||
      !timestampGranularities.length ||
      timestampGranularities.length > 2 ||
      new Set(timestampGranularities).size !== timestampGranularities.length ||
      timestampGranularities.some((value) => !['word', 'segment'].includes(value)))
  )
    throw new ApiError(
      400,
      'Use distinct word and/or segment timestamp granularities.',
      'invalid_parameter',
      'timestamp_granularities',
    );
  if (timestampGranularities !== undefined && format !== 'verbose_json')
    throw new ApiError(
      400,
      'Timestamp granularities require verbose_json.',
      'invalid_parameter',
      'response_format',
    );
  if (selected.capabilities.punctuation === false && boolean('punctuation', false))
    throw unsupportedCapability(
      'Punctuation post-processing is unavailable for this model.',
      'punctuation',
    );
  if (values.hotwords !== undefined && values.keywords !== undefined)
    throw new ApiError(
      400,
      'Send keywords or hotwords, not both.',
      'invalid_parameter',
      'keywords',
    );
  const vocabularyParam = values.keywords !== undefined ? 'keywords' : 'hotwords';
  let hotwords = values.keywords ?? values.hotwords ?? [];
  if (typeof hotwords === 'string') {
    try {
      hotwords = JSON.parse(hotwords);
    } catch {
      throw new ApiError(
        400,
        'Vocabulary must be a JSON array.',
        'invalid_parameter',
        vocabularyParam,
      );
    }
  }
  if (
    !Array.isArray(hotwords) ||
    hotwords.length > 32 ||
    hotwords.some((w) => typeof w !== 'string' || !w.length || w.length > 32) ||
    hotwords.join('').length > 256
  )
    throw new ApiError(
      400,
      'Use at most 32 hotwords, each 1–32 characters, total 256.',
      'invalid_parameter',
      vocabularyParam,
    );
  const prompt = values.prompt ?? '';
  if (typeof prompt !== 'string' || prompt.length > 256)
    throw new ApiError(400, 'prompt may not exceed 256 characters.', 'invalid_parameter', 'prompt');
  // Context vocabulary only; this model does not follow natural-language instructions.
  hotwords = [
    ...new Set([
      ...hotwords,
      ...prompt
        .split(/[\s，,。；;]+/u)
        .filter((w) => w.length >= 2)
        .map((w) => w.slice(0, 32)),
    ]),
  ].slice(0, 32);
  if (hotwords.join('').length > 256)
    throw new ApiError(
      400,
      'Combined hotwords and prompt exceed 256 characters.',
      'invalid_parameter',
      vocabularyParam,
    );
  if (selected.capabilities.contextual_biasing === false && (hotwords.length || prompt.length))
    throw unsupportedCapability(
      'Contextual vocabulary is unavailable for this model.',
      prompt ? 'prompt' : vocabularyParam,
    );
  const score = Number(values.hotword_score ?? 1.5);
  if (!Number.isFinite(score) || score < 0 || score > 3)
    throw new ApiError(
      400,
      'hotword_score must be between 0 and 3.',
      'invalid_parameter',
      'hotword_score',
    );
  let chunking = values.chunking_strategy;
  if (typeof chunking === 'string' && chunking !== 'auto') {
    try {
      chunking = JSON.parse(chunking);
    } catch {
      throw new ApiError(
        400,
        'Use auto or a server_vad object.',
        'invalid_parameter',
        'chunking_strategy',
      );
    }
  }
  if (chunking !== undefined && values.vad !== undefined)
    throw new ApiError(
      400,
      'Send chunking_strategy or vad, not both.',
      'invalid_parameter',
      'chunking_strategy',
    );
  const vad = chunking !== undefined ? chunking !== null : boolean('vad', false);
  if (vad && selected.capabilities.vad === false)
    throw unsupportedCapability(
      'Voice activity chunking is unavailable for this model.',
      chunking !== undefined ? 'chunking_strategy' : 'vad',
    );
  let vadConfig;
  if (chunking !== undefined && chunking !== null)
    vadConfig = parseVadConfig(chunking === 'auto' ? {} : chunking);
  return {
    model: selected.id,
    language: selected.capabilities.languages[0],
    format,
    includeLogprobs: include.includes('logprobs'),
    hotwords,
    hotwordScore: score,
    vocabularyParam,
    punctuation: boolean('punctuation', false),
    vad,
    vadConfig,
    normalizeAudio: chunking === 'auto',
    stream,
    streamFormat,
    timestampGranularities,
  };
}

export class HotwordBias {
  constructor(tokens, words = [], score = 1.5, param = 'hotwords') {
    this.score = score;
    this.phrases = [];
    if (!words.length) return;
    const vocabulary = tokens
      .map((token, id) => [token.replaceAll('▁', ' '), id])
      .filter(([token, id]) => id > 2 && token && !token.startsWith('<'))
      .sort((a, b) => b[0].length - a[0].length);
    this.phrases = words.map((word) => {
      const ids = [];
      let remaining = word;
      while (remaining) {
        const found = vocabulary.find(([token]) => remaining.startsWith(token));
        if (!found)
          throw new ApiError(
            400,
            'A hotword is outside the model vocabulary.',
            'invalid_parameter',
            param,
          );
        ids.push(found[1]);
        remaining = remaining.slice(found[0].length);
      }
      return ids;
    });
  }
  next(history) {
    const scores = new Map();
    for (const phrase of this.phrases) {
      for (let prefix = 0; prefix < phrase.length; prefix++) {
        if (prefix > history.length) break;
        if (
          prefix &&
          !phrase.slice(0, prefix).every((id, i) => id === history[history.length - prefix + i])
        )
          continue;
        scores.set(
          phrase[prefix],
          Math.max(scores.get(phrase[prefix]) ?? 0, this.score * (prefix === 0 ? 0.25 : 1)),
        );
      }
    }
    return scores;
  }
}
export function punctuate(text, language = 'zh') {
  if (!text) return '';
  if (language === 'en') return /[.!?]$/u.test(text) ? text : text + '.';
  const body = text.replace(/([\p{Script=Han}])(?=但是|不过|因此|然后|首先|其次|最后)/gu, '$1，');
  return /[。！？!?]$/u.test(body)
    ? body
    : body +
        (/吗$/u.test(body) || /(?:多少|什么|怎么|哪|是否|能否|有没有|可不可以).*呢$/u.test(body)
          ? '？'
          : '。');
}
const clock = (seconds, separator) => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}${separator}${String(ms % 1000).padStart(3, '0')}`;
};
export function captions(result) {
  const cues = [];
  for (const segment of result.segments) {
    for (let at = 0; at < segment.words.length; at += 24) {
      const words = segment.words.slice(at, at + 24);
      const start = Math.min(words[0].start, Math.max(0, result.duration - 0.04));
      cues.push({
        start,
        end: Math.min(result.duration, Math.max(start + 0.04, words.at(-1).end)),
        text: words
          .map((w) => w.word)
          .join('')
          .trim(),
      });
    }
  }
  if (result.punctuation) for (const cue of cues) cue.text = punctuate(cue.text, result.language);
  return cues;
}
export function formatTranscript(result, format, timestampGranularities) {
  if (format === 'json')
    return {
      body: JSON.stringify({
        text: result.text,
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.logprobs ? { logprobs: result.logprobs } : {}),
      }),
      contentType: 'application/json; charset=utf-8',
    };
  if (format === 'verbose_json')
    return {
      body: JSON.stringify({
        task: 'transcribe',
        text: result.text,
        language: result.language ?? 'zh',
        duration: result.duration,
        ...(result.usage ? { usage: result.usage } : {}),
        ...(timestampGranularities === undefined || timestampGranularities.includes('segment')
          ? { segments: result.segments }
          : {}),
        ...(timestampGranularities?.includes('word')
          ? { words: result.segments.flatMap((segment) => segment.words) }
          : {}),
        timestamp_kind: result.timestampKind ?? 'token_emission',
        punctuation_mode: result.punctuation ? 'rule_based' : 'none',
        logprob_kind: result.logprobKind ?? 'greedy_alignment_conditional',
      }),
      contentType: 'application/json; charset=utf-8',
    };
  if (format === 'text') return { body: result.text, contentType: 'text/plain; charset=utf-8' };
  const sep = format === 'srt' ? ',' : '.';
  const body = captions(result)
    .map(
      (cue, i) =>
        `${format === 'srt' ? i + 1 + '\n' : ''}${clock(cue.start, sep)} --> ${clock(cue.end, sep)}\n${cue.text}\n`,
    )
    .join('\n');
  return {
    body: (format === 'vtt' ? 'WEBVTT\n\n' : '') + body,
    contentType:
      format === 'vtt' ? 'text/vtt; charset=utf-8' : 'application/x-subrip; charset=utf-8',
  };
}

// Whisper's compression heuristic is UTF-8 bytes / zlib-compressed bytes.
// The transducer has no calibrated no-speech probability; omit that field.
export async function enrichTranscript(result) {
  for (const segment of result.segments) {
    const bytes = new TextEncoder().encode(segment.text);
    const compressed = await new Response(
      new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate')),
    ).arrayBuffer();
    segment.compression_ratio = bytes.length / compressed.byteLength;
  }
  return result;
}
