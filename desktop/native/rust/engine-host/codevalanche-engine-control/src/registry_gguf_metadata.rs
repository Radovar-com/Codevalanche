use super::{
    gguf_fixed_value_size, gguf_int_value, oversized_string_refusal, read_int_array, skip_array,
    split_import_refusal, GgufHeader, HeaderReader, RegistryRefusal, MAX_GGUF_HEADER_READ_BYTES,
    MAX_GGUF_STRING_BYTES,
};

pub(super) fn read(
    mut reader: HeaderReader,
    kv_count: u64,
    standalone_import: bool,
) -> Result<GgufHeader, RegistryRefusal> {
    let mut header = GgufHeader::default();
    // Only the int suffixes the contract needs are retained, bounded, so a
    // hostile header cannot balloon memory through key volume.
    let mut int_values: Vec<(String, u64)> = Vec::new();
    let mut array_values: Vec<(String, Vec<u64>)> = Vec::new();

    'kvs: for _ in 0..kv_count {
        if reader.consumed >= MAX_GGUF_HEADER_READ_BYTES {
            break;
        }
        let Ok(key_len) = reader.read_u64() else { break };
        if key_len > MAX_GGUF_STRING_BYTES {
            return Err(oversized_string_refusal(key_len));
        }
        let Ok(key_bytes) = reader.read_bytes(key_len as usize) else { break };
        let key = String::from_utf8_lossy(&key_bytes).to_string();
        let Ok(value_type) = reader.read_u32() else { break };
        match value_type {
            8 => {
                let Ok(text_len) = reader.read_u64() else { break };
                if text_len > MAX_GGUF_STRING_BYTES {
                    return Err(oversized_string_refusal(text_len));
                }
                if key == "general.architecture" {
                    let Ok(text_bytes) = reader.read_bytes(text_len as usize) else { break };
                    let text = String::from_utf8_lossy(&text_bytes).trim().to_string();
                    if !text.is_empty() {
                        header.architecture = Some(text);
                    }
                } else if reader.skip(text_len).is_err() {
                    break;
                }
            }
            // An array is skipped UNLESS it is one of the two the KV estimate
            // needs. Reading those two is what lets a per-layer architecture
            // (Gemma 4) be sized at all; every other array is still skipped by
            // computed size, and the read is bounded to `MAX_GGUF_ARRAY_ELEMENTS`
            // entries so a hostile header cannot balloon memory through length.
            9 => {
                let wanted = key.ends_with(".attention.head_count_kv")
                    || key.ends_with(".attention.sliding_window_pattern");
                if wanted {
                    match read_int_array(&mut reader)? {
                        Some(values) => {
                            if array_values.len() < 8 {
                                array_values.push((key, values));
                            }
                        }
                        None => break,
                    }
                } else {
                    match skip_array(&mut reader)? {
                        true => {}
                        false => break,
                    }
                }
            }
            other => {
                let Some(size) = gguf_fixed_value_size(other) else { break };
                let Ok(value_bytes) = reader.read_bytes(size as usize) else { break };
                // Discovery loads complete sets through their first file. Only
                // the one-file importer must decline a renamed part.
                if standalone_import && key == "split.count"
                    && gguf_int_value(other, &value_bytes).is_some_and(|count| count > 1)
                {
                    return Err(split_import_refusal());
                }
                if int_values.len() < 64
                    && (key.ends_with(".block_count")
                        || key.ends_with(".context_length")
                        || key.ends_with(".embedding_length")
                        || key.ends_with(".attention.head_count")
                        || key.ends_with(".attention.head_count_kv")
                        || key.ends_with(".attention.key_length")
                        || key.ends_with(".attention.value_length")
                        || key.ends_with(".attention.key_length_swa")
                        || key.ends_with(".attention.value_length_swa")
                        || key.ends_with(".attention.sliding_window")
                        || key.ends_with(".expert_count")
                        || key.ends_with(".expert_used_count"))
                {
                    if let Some(value) = gguf_int_value(other, &value_bytes) {
                        int_values.push((key, value));
                    }
                }
                continue 'kvs;
            }
        }
    }

    if let Some(architecture) = &header.architecture {
        // Keys are matched against THIS header's own architecture prefix: a
        // GGUF may carry figures for several, and reading another's would
        // size the cache for a model that is not being loaded.
        for (key, value) in &int_values {
            let Some(suffix) = key.strip_prefix(&format!("{architecture}.")) else {
                continue;
            };
            match suffix {
                "block_count" => header.block_count = Some(*value),
                "context_length" => header.context_length = Some(*value),
                "embedding_length" => header.embedding_length = Some(*value),
                "attention.head_count" => header.head_count = Some(*value),
                "attention.head_count_kv" => header.head_count_kv = Some(*value),
                "attention.key_length" => header.key_length = Some(*value),
                "attention.value_length" => header.value_length = Some(*value),
                "attention.key_length_swa" => header.key_length_swa = Some(*value),
                "attention.value_length_swa" => header.value_length_swa = Some(*value),
                "attention.sliding_window" => header.sliding_window = Some(*value),
                "expert_count" => header.expert_count = Some(*value),
                "expert_used_count" => header.expert_used_count = Some(*value),
                _ => {}
            }
        }
        for (key, values) in &array_values {
            let Some(suffix) = key.strip_prefix(&format!("{architecture}.")) else {
                continue;
            };
            match suffix {
                "attention.head_count_kv" => {
                    header.head_count_kv_per_layer = values.clone();
                }
                "attention.sliding_window_pattern" => {
                    header.sliding_window_pattern =
                        values.iter().map(|value| *value != 0).collect();
                }
                _ => {}
            }
        }
    }
    Ok(header)
}
