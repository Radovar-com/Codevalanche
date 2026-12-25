use codevalanche_voice::synthesis::{encode_wav, normalize_text, speech_level, trim_samples};

#[test]
fn synthesis_preserves_english_and_normalizes_model_text() {
    assert_eq!(
        normalize_text("She's speaking – clearly").unwrap(),
        "<en>She's speaking - clearly.</en>"
    );
    assert_eq!(
        normalize_text("  e.g.,  it's fine!  ").unwrap(),
        "<en>for example, it's fine!</en>"
    );
    assert!(normalize_text("😀♥").is_err());
    assert!(normalize_text(&"a".repeat(301)).is_err());
}

#[test]
fn synthesis_wav_rounds_negative_half_towards_positive_infinity_like_javascript() {
    let wav = encode_wav(&[-1.0, -0.5 / 32768.0, 0.0, 1.0], 44_100).unwrap();
    assert_eq!(&wav[..4], b"RIFF");
    assert_eq!(&wav[8..16], b"WAVEfmt ");
    assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), 44_100);
    assert_eq!(&wav[44..], &[0, 128, 0, 0, 0, 0, 255, 127]);
    assert!(encode_wav(&[f32::NAN], 44_100).is_err());
    assert!(encode_wav(&[], 44_100).is_err());
    assert!(encode_wav(&[0.0], 0).is_err());
}

#[test]
fn synthesis_trims_only_the_predicted_duration() {
    assert_eq!(
        trim_samples(&[1., 2., 3., 4., 5.], 0.3, 10).unwrap(),
        &[1., 2., 3.]
    );
    assert!(trim_samples(&[1.], f64::NAN, 44_100).is_err());
    assert!(trim_samples(&[1.], 2., 10).is_err());
}

#[test]
fn every_sentence_is_lifted_alike_and_no_peak_is_cut() {
    // Two sentences as the model writes them: one with a loud syllable, one without.
    let calm = [0.05f32, -0.1, 0.25];
    let sentence = |loudest: f32| [&calm[..], &[loudest, -loudest]].concat();
    for loudest in [0.25, 0.43, 0.7, 1., 1.4] {
        let louder = speech_level(&sentence(loudest));
        assert_eq!(louder[..3], [0.1, -0.2, 0.5], "beside a peak of {loudest}");
        assert!(louder[3] > 0.49 && louder[3] <= 0.8901, "{loudest}: {}", louder[3]);
        assert_eq!(louder[3], -louder[4]);
    }
    // Louder stays louder: a wave is rounded, never folded or flattened below its shoulders.
    let ramp = speech_level(&(0..=60).map(|step| step as f32 / 100.).collect::<Vec<_>>());
    assert!(ramp.windows(2).all(|pair| pair[1] > pair[0]));
    assert_eq!(speech_level(&[0.; 3]), [0.; 3]);
    // Damaged audio is still refused, not turned into a sound.
    for damaged in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        assert!(encode_wav(&speech_level(&[0.1, damaged]), 44_100).is_err());
    }
}
