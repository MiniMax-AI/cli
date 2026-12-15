import { defineCommand } from '../../command';
import { CLIError } from '../../errors/base';
import { ExitCode } from '../../errors/codes';
import { request, requestJson } from '../../client/http';
import { speechEndpoint } from '../../client/endpoints';
import { detectOutputFormat, formatOutput, dryRun } from '../../output/formatter';
import { saveAudioOutput } from '../../output/audio';
import { writeFileSync } from 'fs';
import { readTextFromPathOrStdin } from '../../utils/fs';
import { T2A_FORMATS, formatList, validateAudioFormat, validateT2AStreaming, t2aDefaultSampleRate } from '../../utils/audio-formats';
import { pipeAudioStream } from '../../utils/audio-stream';
import type { Config } from '../../config/schema';
import type { GlobalFlags } from '../../types/flags';
import type { SpeechRequest, SpeechResponse } from '../../types/api';

export default defineCommand({
  name: 'speech synthesize',
  description: 'Synchronous TTS, up to 10k chars (speech-2.8-hd / 2.6 / 02)',
  apiDocs: '/docs/api-reference/speech-t2a-http',
  usage: 'mmx speech synthesize --text <text> [--out <path>] [flags]',
  options: [
    { flag: '--model <model>',           description: 'Model ID (default: speech-2.8-hd)' },
    { flag: '--text <text>',             description: 'Text to synthesize' },
    { flag: '--text-file <path>',        description: 'Read text from file (use - for stdin)' },
    { flag: '--voice <id>',              description: 'Voice ID (default: English_expressive_narrator)' },
    { flag: '--speed <n>',               description: 'Speech speed multiplier', type: 'number' },
    { flag: '--volume <n>',              description: 'Volume level', type: 'number' },
    { flag: '--pitch <n>',               description: 'Pitch adjustment', type: 'number' },
    { flag: '--emotion <emotion>',       description: 'Emotion: happy, sad, angry, fearful, disgusted, surprised, calm, fluent, whisper (passed through as-is; see API Reference below for new values)' },
    { flag: '--text-normalization',      description: 'Enable Chinese/English text normalization' },
    { flag: '--latex-read',              description: 'Read LaTeX formulas ($$...$$, Chinese only)' },
    { flag: '--format <fmt>',            description: `Audio format: ${formatList(T2A_FORMATS)} (default: mp3)` },
    { flag: '--sample-rate <hz>',        description: 'Sample rate (default: 32000)', type: 'number' },
    { flag: '--bitrate <bps>',           description: 'Bitrate (default: 128000)', type: 'number' },
    { flag: '--channels <n>',            description: 'Audio channels (default: 1)', type: 'number' },
    { flag: '--language <code>',         description: 'Language boost' },
    { flag: '--subtitles',               description: 'Include subtitle timing data' },
    { flag: '--pronunciation <from/to>', description: 'Custom pronunciation (repeatable)', type: 'array' },
    { flag: '--out <path>',              description: 'Save audio to file (uses hex decoding)' },
    { flag: '--stream',                  description: 'Stream raw audio to stdout' },
  ],
  examples: [
    'mmx speech synthesize --text "Hello, world!"',
    'mmx speech synthesize --text "Hello, world!" --out hello.mp3',
    'mmx speech synthesize --text "Hello" --subtitles --out hello.mp3',
    'echo "Breaking news." | mmx speech synthesize --text-file - --out news.mp3',
    'mmx speech synthesize --text "Stream" --stream | mpv --no-terminal -',
  ],
  async run(config: Config, flags: GlobalFlags) {
    let text = (flags.text ?? (flags._positional as string[]|undefined)?.[0]) as string | undefined;

    if (flags.textFile) {
      text = readTextFromPathOrStdin(flags.textFile as string);
    }

    if (!text) {
      throw new CLIError(
        '--text or --text-file is required.',
        ExitCode.USAGE,
        'mmx speech synthesize --text "Hello" --out hello.mp3',
      );
    }

    const model = (flags.model as string)
      || config.defaultSpeechModel
      || 'speech-2.8-hd';
    const voice = (flags.voice as string) || 'English_expressive_narrator';
    const ts = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    const ext = (flags.format as string) || 'mp3';
    validateAudioFormat(ext, T2A_FORMATS);
    validateT2AStreaming(ext, flags.stream === true);
    const outPath = (flags.out as string | undefined) ?? `speech_${ts}.${ext}`;
    const outFormat = 'hex';

    const body: SpeechRequest = {
      model,
      text,
      voice_setting: {
        voice_id: voice,
        speed: (flags.speed as number) ?? undefined,
        vol: (flags.volume as number) ?? undefined,
        pitch: (flags.pitch as number) ?? undefined,
        emotion: (flags.emotion as string) || undefined,
        text_normalization: flags.textNormalization === true ? true : undefined,
        latex_read: flags.latexRead === true ? true : undefined,
      },
      audio_setting: {
        format: (flags.format as string) || 'mp3',
        sample_rate: (flags.sampleRate as number) ?? t2aDefaultSampleRate(ext, 32000),
        bitrate: (flags.bitrate as number) ?? 128000,
        channel: (flags.channels as number) ?? 1,
      },
      output_format: outFormat,
      stream: flags.stream === true,
    };

    if (flags.language) body.language_boost = flags.language as string;
    if (flags.subtitles) body.subtitle_enable = true;  // Correct API parameter name

    if (flags.pronunciation) {
      body.pronunciation_dict = {
        tone: flags.pronunciation as string[],
      };
    }

    if (dryRun(config, body)) return;

    const format = detectOutputFormat(config.output);
    const url = speechEndpoint(config.baseUrl);

    if (flags.stream) {
      const res = await request(config, { url, method: 'POST', body, stream: true });
      await pipeAudioStream(res);
      return;
    }

    const response = await requestJson<SpeechResponse>(config, {
      url,
      method: 'POST',
      body,
    });

    if (!config.quiet) process.stderr.write(`[Model: ${model}]\n`);
    const deferOutputForSubtitles = format === 'json' && !config.quiet && Boolean(flags.subtitles);
    const audioOutput = saveAudioOutput(response, outPath, format, config.quiet, {
      deferOutput: deferOutputForSubtitles,
    });
    let subtitlePath: string | undefined;

    // Download and save subtitle file when --subtitles is requested
    if (flags.subtitles && response.data.subtitle_file) {
      try {
        // Download the subtitle JSON file from the URL
        const subtitleRes = await fetch(response.data.subtitle_file);
        if (!subtitleRes.ok) {
          throw new CLIError(`Failed to download subtitle file: ${subtitleRes.status}`, ExitCode.GENERAL);
        }
        // API returns a flat array, not { subtitles: [...] }
        const subtitleArray = await subtitleRes.json() as Array<{ text: string; time_begin: number; time_end: number }>;
        
        if (subtitleArray?.length) {
          // Convert to SRT format (API returns time in milliseconds)
          const savedSubtitlePath = outPath.replace(/\.[^.]+$/, '') + '.srt';
          const srtContent = subtitleArray
            .map((s, i) => {
              // API already returns milliseconds, use directly
              const fmt = (ms: number) => {
                const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
                const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
                const sec = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
                const mil = String(Math.round(ms % 1000)).padStart(3, '0');
                return `${h}:${m}:${sec},${mil}`;
              };
              return `${i + 1}\n${fmt(s.time_begin)} --> ${fmt(s.time_end)}\n${s.text}`;
            })
            .join('\n\n');
          writeFileSync(savedSubtitlePath, srtContent, 'utf-8');
          subtitlePath = savedSubtitlePath;
          if (!deferOutputForSubtitles) {
            if (!config.quiet) {
              console.log(formatOutput({ subtitles: savedSubtitlePath }, format));
            } else {
              console.log(savedSubtitlePath);
            }
          }
        }
      } catch (err) {
        // Non-fatal: log warning but don't fail the whole synthesis
        if (!config.quiet) {
          process.stderr.write(`Warning: failed to download subtitles: ${(err as Error).message}\n`);
        }
      }
    } else if (flags.subtitles && !response.data.subtitle_file) {
      // Warn if --subtitles was requested but API didn't return subtitle_file
      if (!config.quiet) {
        process.stderr.write(`Warning: subtitles requested but not returned by API\n`);
      }
    }

    if (deferOutputForSubtitles) {
      console.log(formatOutput(
        subtitlePath ? { ...audioOutput, subtitles: subtitlePath } : audioOutput,
        format,
      ));
    }
  },
});
