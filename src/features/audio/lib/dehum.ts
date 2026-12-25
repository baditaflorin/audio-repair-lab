import FFT from "fft.js";
import type { HumFrequencyOption } from "../types";

export interface BiquadCoefficients {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

const harmonicCount = 6;
const defaultQ = 32;

/** Where "auto" looks for the ground tone of the hum. */
export const humRange = { low: 40, high: 70 };
const minimumHeight = 12;
const minimumScore = 50;
const analysisRate = 2000;
const analysisSize = 8192;
const maximumFrames = 200;

export function notchCoefficients(
  centerHz: number,
  sampleRate: number,
  q = defaultQ
): BiquadCoefficients {
  const safeQ = Math.max(1, q);
  const omega = (2 * Math.PI * centerHz) / Math.max(1, sampleRate);
  const cos = Math.cos(omega);
  const alpha = Math.sin(omega) / (2 * safeQ);
  const a0 = 1 + alpha;

  return {
    b0: 1 / a0,
    b1: (-2 * cos) / a0,
    b2: 1 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0
  };
}

export function applyBiquad(input: Float32Array, coeffs: BiquadCoefficients): Float32Array {
  const output = new Float32Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i += 1) {
    const x = input[i] ?? 0;
    const y = coeffs.b0 * x + coeffs.b1 * x1 + coeffs.b2 * x2 - coeffs.a1 * y1 - coeffs.a2 * y2;
    output[i] = y;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
  }
  return output;
}

export function applyZeroPhaseBiquad(
  input: Float32Array,
  coeffs: BiquadCoefficients
): Float32Array {
  const forward = applyBiquad(input, coeffs);
  const reversed = forward.slice().reverse();
  const reversedFiltered = applyBiquad(reversed, coeffs);
  return new Float32Array(reversedFiltered).reverse();
}

/**
 * Finds the hum in the sound itself. Mains hum is 50 or 60 Hz, but a recording that is played at
 * another speed carries it somewhere else. A hum stays all the time, a voice does not: so the
 * median over all frames keeps the lines of the hum and drops the voice.
 * Returns undefined when no steady hum stands out.
 */
export function detectHumFrequency(
  channels: Float32Array[],
  sampleRate: number
): number | undefined {
  const spectrum = steadySpectrum(channels, sampleRate);
  if (!spectrum) return undefined;
  const { levels, binHz, lineHz } = spectrum;

  const levelBetween = (from: number, to: number) => {
    const part = levels.slice(Math.max(1, Math.round(from / binHz)), Math.round(to / binHz) + 1);
    return part.length ? median(part) : -Infinity;
  };
  // How far a line stands above the sound on both sides of it, in decibels.
  const heights = levels.map((level, bin) => {
    const hz = bin * binHz;
    if (hz < humRange.low - lineHz) return 0;
    const below = levelBetween(hz - lineHz - 6, hz - lineHz);
    const above = levelBetween(hz + lineHz, hz + lineHz + 6);
    return Math.max(0, level - Math.max(below, above));
  });
  const heightAt = (hz: number) => heights[Math.round(hz / binHz)] ?? 0;

  let best = 0;
  let bestScore = 0;
  for (let hz = humRange.low; hz <= humRange.high; hz += 0.02) {
    let score = 0;
    for (let harmonic = 1; harmonic <= harmonicCount; harmonic += 1) {
      score += heightAt(hz * harmonic);
    }
    if (score > bestScore) {
      best = hz;
      bestScore = score;
    }
  }

  // Every overtone that is there helps to say the number more exactly: f = sum(h * line) / sum(h * h).
  const found: number[] = [];
  let weighted = 0;
  let weights = 0;
  for (let harmonic = 1; harmonic <= harmonicCount; harmonic += 1) {
    const bin = strongestBin(levels, best * harmonic, lineHz / 2, binHz);
    if ((heights[bin] ?? 0) < minimumHeight) continue;
    found.push(harmonic);
    weighted += harmonic * peakPosition(levels, bin) * binHz;
    weights += harmonic * harmonic;
  }

  // Many recordings have lost the ground tone. Then two neighbouring overtones must be there: a
  // steady note of music would only give every second or third one.
  const neighbours = found.some((harmonic) => found.includes(harmonic + 1));
  if (!found.includes(1) && !(neighbours && bestScore >= minimumScore)) return undefined;
  return Math.round((weighted / weights) * 100) / 100;
}

/** The frequency to cut, or undefined when "auto" finds no hum. */
export function resolveHumFrequency(
  option: HumFrequencyOption,
  channels: Float32Array[],
  sampleRate: number
): number | undefined {
  if (option === "50") return 50;
  if (option === "60") return 60;
  return detectHumFrequency(channels, sampleRate);
}

export function removeHumFromChannels(
  channels: Float32Array[],
  sampleRate: number,
  fundamental: number,
  options: { harmonics?: number; q?: number } = {}
): Float32Array[] {
  const harmonics = Math.max(1, options.harmonics ?? harmonicCount);
  const q = options.q ?? defaultQ;
  const coefficients: BiquadCoefficients[] = [];
  for (let harmonic = 1; harmonic <= harmonics; harmonic += 1) {
    const frequency = fundamental * harmonic;
    if (frequency >= sampleRate / 2 - 5) break;
    coefficients.push(notchCoefficients(frequency, sampleRate, q));
  }
  if (coefficients.length === 0) {
    return channels.map((channel) => new Float32Array(channel));
  }
  return channels.map((channel) => {
    let output = new Float32Array(channel.length);
    output.set(channel);
    for (const coeffs of coefficients) {
      const next = applyZeroPhaseBiquad(output, coeffs);
      output = new Float32Array(next.length);
      output.set(next);
    }
    return output;
  });
}

/** Level of every frequency up to the last overtone, in decibels, as the median over all frames. */
function steadySpectrum(channels: Float32Array[], sampleRate: number) {
  const factor = Math.max(1, Math.round(sampleRate / analysisRate));
  const rate = sampleRate / factor;
  const length = Math.min(analysisSize, Math.floor((channels[0]?.length ?? 0) / factor));
  if (length < rate / 2) return undefined;

  const fft = new FFT(analysisSize);
  const window = hannWindow(length);
  const binHz = rate / analysisSize;
  const bins = Math.ceil((humRange.high * harmonicCount + 10) / binHz);
  const power = new Array<number>(bins).fill(0);

  for (const channel of channels) {
    const samples = reduceRate(channel, factor);
    const last = samples.length - length;
    const count = Math.min(maximumFrames, 1 + Math.ceil(last / (length / 2)));
    const frames: number[][] = [];
    for (let frame = 0; frame < count; frame += 1) {
      const start = count === 1 ? 0 : Math.round((last * frame) / (count - 1));
      const input = new Array<number>(analysisSize).fill(0);
      for (let i = 0; i < length; i += 1) input[i] = (samples[start + i] ?? 0) * (window[i] ?? 0);
      const spectrum = fft.createComplexArray();
      fft.realTransform(spectrum, input);
      frames.push(
        power.map((_, bin) => {
          const real = spectrum[bin * 2] ?? 0;
          const imag = spectrum[bin * 2 + 1] ?? 0;
          return (16 * (real * real + imag * imag)) / (length * length);
        })
      );
    }
    for (let bin = 0; bin < bins; bin += 1) {
      power[bin] = (power[bin] ?? 0) + median(frames.map((frame) => frame[bin] ?? 0));
    }
  }

  // Two neighbouring lines of a Hann window can be told apart from this distance on.
  return {
    levels: power.map((p) => 10 * Math.log10(p + 1e-12)),
    binHz,
    lineHz: (2 * rate) / length
  };
}

/** Keeps every factor-th sample, each one as a weighted mean of the samples around it. */
function reduceRate(samples: Float32Array, factor: number): Float32Array {
  if (factor === 1) return samples;
  const weights = hannWindow(factor * 8).map((value) => value * value);
  const total = weights.reduce((sum, value) => sum + value, 0);
  const output = new Float32Array(Math.floor(samples.length / factor));
  for (let i = 0; i < output.length; i += 1) {
    const start = i * factor - factor * 4;
    let sum = 0;
    for (let j = 0; j < weights.length; j += 1)
      sum += (samples[start + j] ?? 0) * (weights[j] ?? 0);
    output[i] = sum / total;
  }
  return output;
}

function hannWindow(size: number): Float32Array {
  return Float32Array.from(
    { length: size },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size)
  );
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function strongestBin(levels: number[], hz: number, reach: number, binHz: number): number {
  const from = Math.round((hz - reach) / binHz);
  const to = Math.round((hz + reach) / binHz);
  let best = Math.round(hz / binHz);
  for (let bin = from; bin <= to; bin += 1) {
    if ((levels[bin] ?? -Infinity) > (levels[best] ?? -Infinity)) best = bin;
  }
  return best;
}

/** Top of the parabola through a bin and its two neighbours. */
function peakPosition(levels: number[], bin: number): number {
  const left = levels[bin - 1] ?? 0;
  const middle = levels[bin] ?? 0;
  const right = levels[bin + 1] ?? 0;
  const bend = left - 2 * middle + right;
  return bend < 0 ? bin + (0.5 * (left - right)) / bend : bin;
}
