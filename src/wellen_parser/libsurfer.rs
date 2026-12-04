use wellen::{FileFormat, Hierarchy, CompressedTimeTable};
use bincode::Options;

use crate::{_file_format, _hierarchy, _time_table, BINCODE_OPTIONS, SurferStatus, outputlog, process_hierarchy, process_time_table, sendtransitiondatachunk, setchunksize};

const MAX_CHUNK_SIZE: u32 = 1024 * 32;

pub struct SurferRemote;

/*
  These are the four routes that the surfer server uses (get_status, get_hierarchy, get_timetable, get_signals).
  The HTTP call is done in Typescript and the full response body is passed to these functions.
 */

impl SurferRemote {
  // data_type values must match RemoteDataType in surfer_handler.ts
  // Returns the remote filename for status data, and an empty string otherwise.
  pub fn loadremotedata(data_type: u32, data: Vec<u8>) -> String {
    match data_type {
      0 => Self::loadremotehierarchy(data),
      1 => Self::loadremotetimetable(data),
      2 => Self::loadremotesignals(data),
      3 => return Self::loadremotestatus(data),
      _ => outputlog(&format!("Invalid remote data type: {}", data_type)),
    }
    String::new()
  }

  pub fn loadremotestatus(status_data: Vec<u8>) -> String {
    let status_text = match String::from_utf8(status_data) {
      Ok(text) => text,
      Err(_) => {
        outputlog("Failed to decode status data as UTF-8");
        return "{}".to_string();
      }
    };
    
    let status: SurferStatus = match serde_json::from_str(&status_text) {
      Ok(status) => status,
      Err(e) => {
        outputlog(&format!("Failed to parse status JSON: {:?}", e));
        return "{}".to_string();
      }
    };
    
    outputlog(&format!("Connected to Surfer server: {}", status.filename));
    outputlog(&format!("File format: {}, Wellen version: {}, Surfer version: {}", 
        status.file_format, status.wellen_version, status.surfer_version));
    outputlog(&format!("Bytes loaded: {}/{}", status.bytes_loaded, status.bytes));
    
    status.filename
  }

  pub fn loadremotehierarchy(hierarchy_data: Vec<u8>) {
    let raw = match lz4_flex::decompress_size_prepended(&hierarchy_data) {
      Ok(raw) => raw,
      Err(e) => {
        outputlog(&format!("Failed to decompress hierarchy data: {:?}", e));
        return;
      }
    };
    
    let mut reader = std::io::Cursor::new(raw);
    let opts = BINCODE_OPTIONS.allow_trailing_bytes();
    
    let file_format: FileFormat = match opts.deserialize_from(&mut reader) {
      Ok(format) => format,
      Err(e) => {
        outputlog(&format!("Failed to deserialize file format: {:?}", e));
        return;
      }
    };
    
    let hierarchy: Hierarchy = match BINCODE_OPTIONS.deserialize_from(&mut reader) {
      Ok(hierarchy) => hierarchy,
      Err(e) => {
        outputlog(&format!("Failed to deserialize hierarchy: {:?}", e));
        return;
      }
    };
    
    let mut global_hierarchy = _hierarchy.lock().unwrap();
    let mut global_file_format = _file_format.lock().unwrap();
    *global_hierarchy = Some(hierarchy);
    *global_file_format = file_format;
    
    let hier = global_hierarchy.as_ref().unwrap();
    process_hierarchy(hier);
  }

  pub fn loadremotetimetable(timetable_data: Vec<u8>) {
    let compressed: CompressedTimeTable = match BINCODE_OPTIONS.deserialize(&timetable_data) {
      Ok(compressed) => compressed,
      Err(e) => {
        outputlog(&format!("Failed to deserialize time table: {:?}", e));
        return;
      }
    };
    
    let time_table = compressed.uncompress();
    let mut global_time_table = _time_table.lock().unwrap();
    *global_time_table = Some(time_table);

    process_time_table(&global_time_table);
  }

  pub fn loadremotesignals(signals_data: Vec<u8>) {
    let mut reader = std::io::Cursor::new(signals_data);
    
    let num_ids = match leb128::read::unsigned(&mut reader) {
      Ok(num_ids) => num_ids,
      Err(e) => {
        outputlog(&format!("Failed to read signal count: {:?}", e));
        return;
      }
    };
    
    if num_ids == 0 {
      outputlog("No signals in remote response");
      return;
    }
    
    let opts = BINCODE_OPTIONS.allow_trailing_bytes();
    let mut signals = Vec::new();
    
    // Deserialize all but the last signal with trailing bytes allowed
    for i in 0..(num_ids - 1) {
      let compressed: wellen::CompressedSignal = match opts.deserialize_from(&mut reader) {
        Ok(compressed) => compressed,
        Err(e) => {
          outputlog(&format!("Failed to deserialize signal {}: {:?}", i, e));
          return;
        }
      };
      
      let signal = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| compressed.uncompress())) {
        Ok(signal) => signal,
        Err(_) => {
          outputlog(&format!("Failed to uncompress signal {} (panic caught)", i));
          return;
        }
      };
      
      signals.push((signal.signal_ref(), signal));
    }
    
    // Deserialize the final signal (should consume all remaining bytes)
    let final_compressed: wellen::CompressedSignal = match BINCODE_OPTIONS.deserialize_from(&mut reader) {
      Ok(compressed) => compressed,
      Err(e) => {
        outputlog(&format!("Failed to deserialize final signal: {:?}", e));
        return;
      }
    };
    
    let final_signal = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| final_compressed.uncompress())) {
      Ok(signal) => signal,
      Err(_) => {
        outputlog("Failed to uncompress final signal (panic caught)");
        return;
      }
    };
    
    signals.push((final_signal.signal_ref(), final_signal));
    
    let global_time_table = _time_table.lock().unwrap();
    let time_table = match global_time_table.as_ref() {
      Some(time_table) => time_table,
      None => {
        outputlog("Warning: No time table available to process remote signals");
        return;
      }
    };
    
    for (signal_ref, signal) in signals.iter() {
      let signalid = signal_ref.index() as u32;
      let time_index = signal.time_indices();
      let mut result = String::from("[");
      let mut min = 0.0;
      let mut max = 0.0;
      
      for (i, (_, value)) in signal.iter_changes().enumerate() {
        let v = value.to_string();
        let time = time_table[time_index[i] as usize];
        
        if let wellen::SignalValueRef::Real(v) = value {
          min = f64::min(min, v);
          max = f64::max(max, v);
        }
        
        result.push_str(&format!("[{:?},{:?}],", time, v));
      }
      
      if result.len() > 1 { result.pop(); }
      result.push(']');
      
      // Send the data in chunks
      let result_length = result.len() as u32;
      let chunk_count = (result_length as f32 / MAX_CHUNK_SIZE as f32).ceil() as u32;
      
      for i in 0..chunk_count {
        let start = (i * MAX_CHUNK_SIZE) as usize;
        let end = std::cmp::min(((i + 1) * MAX_CHUNK_SIZE) as usize, result.len());
        let chunk = &result[start..end];
        sendtransitiondatachunk(signalid, chunk_count, i, min, max, chunk);
      }
    }
  }
}