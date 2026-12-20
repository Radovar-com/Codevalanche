/** Pinned Supertonic 3 assets; model weights are licensed under OpenRAIL-M. */
export const CODEVALANCHE_NATURAL_VOICE_REVISION = "aafc6e32416a594460b32413efc49d7fe4ce6d46"
const origin = `https://huggingface.co/supertone-oss-archive/supertonic-3/resolve/${CODEVALANCHE_NATURAL_VOICE_REVISION}`
/** Silero VAD is MIT licensed. Its immutable source and wrapper are pinned together. */
export const CODEVALANCHE_SILERO_VAD_REVISION = "5cd7945676eb32225748052e2e6a0580e4686a08"
const sileroOrigin = `https://raw.githubusercontent.com/snakers4/silero-vad/${CODEVALANCHE_SILERO_VAD_REVISION}`

export type CodevalancheNaturalVoiceAsset = Readonly<{
  relativePath: string
  url: string
  sha256: string
  bytes: number
}>

export const CODEVALANCHE_NATURAL_VOICE_ASSETS: readonly CodevalancheNaturalVoiceAsset[] = [
  { relativePath: "onnx/duration_predictor.onnx", url: `${origin}/onnx/duration_predictor.onnx`, sha256: "c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db", bytes: 3700147 },
  { relativePath: "onnx/text_encoder.onnx", url: `${origin}/onnx/text_encoder.onnx`, sha256: "c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff", bytes: 36416150 },
  { relativePath: "onnx/tts.json", url: `${origin}/onnx/tts.json`, sha256: "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09", bytes: 8253 },
  { relativePath: "onnx/unicode_indexer.json", url: `${origin}/onnx/unicode_indexer.json`, sha256: "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f", bytes: 277676 },
  { relativePath: "onnx/vector_estimator.onnx", url: `${origin}/onnx/vector_estimator.onnx`, sha256: "883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c", bytes: 256534781 },
  { relativePath: "onnx/vocoder.onnx", url: `${origin}/onnx/vocoder.onnx`, sha256: "085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba", bytes: 101424195 },
  { relativePath: "voice_styles/F1.json", url: `${origin}/voice_styles/F1.json`, sha256: "bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2", bytes: 292046 },
  { relativePath: "voice_styles/M1.json", url: `${origin}/voice_styles/M1.json`, sha256: "e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b", bytes: 291748 },
  { relativePath: "MODEL-LICENSE.txt", url: `${origin}/LICENSE`, sha256: "0d944a9110fed9a9602d60e0423a272903e7bd21ab060490774efc77c2275e9f", bytes: 15007 },
  { relativePath: "vad/silero_vad.onnx", url: `${sileroOrigin}/src/silero_vad/data/silero_vad.onnx`, sha256: "1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3", bytes: 2327524 },
  { relativePath: "VAD-LICENSE.txt", url: `${sileroOrigin}/LICENSE`, sha256: "2e63e9a38b6e8fc0c7bc37ce174caca1862870856c6daf5697cfb785e925520b", bytes: 1075 },
]
