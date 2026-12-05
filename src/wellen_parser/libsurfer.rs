use wellen::{FileFormat, Hierarchy, CompressedTimeTable};
use bincode::Options;
use crate::{_file_format, _hierarchy, _time_table, BINCODE_OPTIONS, SurferStatus, outputlog, process_hierarchy, process_time_table, send_signals};

// These are the four routes that the surfer server uses (get_status, get_hierarchy, get_timetable, get_signals).
// The HTTP call is done in Typescript and the full response body is passed to these functions.

pub struct SurferRemote;

impl SurferRemote {
  // data_type values must match RemoteDataType in surfer_handler.ts
  // Returns the remote filename for status data ("{}" if it fails), and an empty string otherwise.
  // The loaders return errors with `?`; they are logged here.
  pub fn loadremotedata(data_type: u32, data: Vec<u8>) -> String {
    let result = match data_type {
      0 => Self::loadremotehierarchy(data),
      1 => Self::loadremotetimetable(data),
      2 => Self::loadremotesignals(data),
      3 => return Self::loadremotestatus(data).unwrap_or_else(|e| {
        outputlog(&e);
        "{}".to_string()
      }),
      _ => Err(format!("Invalid remote data type: {}", data_type)),
    };

    if let Err(e) = result {outputlog(&e);}
    String::new()
  }

  fn loadremotestatus(status_data: Vec<u8>) -> Result<String, String> {
    let status_text = String::from_utf8(status_data)
      .map_err(|_| "Failed to decode status data as UTF-8".to_string())?;
    
    let status: SurferStatus = serde_json::from_str(&status_text)
      .map_err(|e| format!("Failed to parse status JSON: {:?}", e))?;
    
    outputlog(&format!("Connected to Surfer server: {}", status.filename));
    outputlog(&format!("File format: {}, Wellen version: {}, Surfer version: {}", 
        status.file_format, status.wellen_version, status.surfer_version));
    outputlog(&format!("Bytes loaded: {}/{}", status.bytes_loaded, status.bytes));
    
    Ok(status.filename)
  }

  fn loadremotehierarchy(hierarchy_data: Vec<u8>) -> Result<(), String> {
    let raw = lz4_flex::decompress_size_prepended(&hierarchy_data)
      .map_err(|e| format!("Failed to decompress hierarchy data: {:?}", e))?;
    
    let mut reader = std::io::Cursor::new(raw);
    let opts = BINCODE_OPTIONS.allow_trailing_bytes();
    
    let file_format: FileFormat = opts.deserialize_from(&mut reader)
      .map_err(|e| format!("Failed to deserialize file format: {:?}", e))?;
    
    let hierarchy: Hierarchy = BINCODE_OPTIONS.deserialize_from(&mut reader)
      .map_err(|e| format!("Failed to deserialize hierarchy: {:?}", e))?;
    
    let mut global_hierarchy = _hierarchy.lock().unwrap();
    let mut global_file_format = _file_format.lock().unwrap();
    *global_hierarchy = Some(hierarchy);
    *global_file_format = file_format;
    
    let hier = global_hierarchy.as_ref().unwrap();
    process_hierarchy(hier);
    Ok(())
  }

  fn loadremotetimetable(timetable_data: Vec<u8>) -> Result<(), String> {
    let compressed: CompressedTimeTable = BINCODE_OPTIONS.deserialize(&timetable_data)
      .map_err(|e| format!("Failed to deserialize time table: {:?}", e))?;
    
    let time_table = compressed.uncompress();
    let mut global_time_table = _time_table.lock().unwrap();
    *global_time_table = Some(time_table);

    process_time_table(&global_time_table);
    Ok(())
  }

  fn loadremotesignals(signals_data: Vec<u8>) -> Result<(), String> {
    let mut reader = std::io::Cursor::new(signals_data);
    let mut signals = Vec::new();
    
    let num_ids = leb128::read::unsigned(&mut reader)
      .map_err(|e| format!("Failed to read signal count: {:?}", e))?;
    
    if num_ids == 0 {
      return Err("No signals in remote response".to_string());
    }
    
    // Trailing-bytes options don't apply here: bincode only checks them when
    // deserializing from a slice, never from a reader.
    for i in 0..num_ids {
      let compressed: wellen::CompressedSignal = BINCODE_OPTIONS.deserialize_from(&mut reader)
        .map_err(|e| format!("Failed to deserialize signal {}: {:?}", i, e))?;
      
      let signal = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| compressed.uncompress()))
        .map_err(|_| format!("Failed to uncompress signal {} (panic caught)", i))?;
      
      signals.push(signal);
    }

    send_signals(signals);
    Ok(())
  }
}
