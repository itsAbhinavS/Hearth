//! Your videos stay where they are: adding one copies nothing, a moved file shows as
//! missing, and removing a video from Hearth never touches the file.

use hearth_lib::library::{Library, CHUNK_SIZE};

#[test]
fn videos_stay_where_they_are() {
    let root = std::env::temp_dir().join(format!("hearth-library-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("videos")).unwrap();
    let file = root.join("videos").join("our_trip.2024.mp4");
    let bytes: Vec<u8> = (0..(CHUNK_SIZE * 2 + 1234)).map(|i| (i % 251) as u8).collect();
    std::fs::write(&file, &bytes).unwrap();
    let data = root.join("data");

    let lib = Library::open(&data).unwrap();
    let (token, title, size) = lib.preview(&file).unwrap();
    assert_eq!((title.as_str(), size), ("our trip 2024", bytes.len() as u64));
    assert_eq!(lib.preview_path(&token).unwrap(), file);

    let v = lib.add(&file, "  Our trip\nto the hills  ", 90.0, b"jpeg").unwrap();
    assert_eq!(v.title, "Our trip to the hills");
    assert_eq!((v.status, v.mine, v.has_thumb), ("ready", true, true));
    // Read straight from the file, piece by piece.
    assert!(lib.read_chunk(&v.id, 0).unwrap() == bytes[..CHUNK_SIZE as usize]);
    assert!(lib.read_chunk(&v.id, 2).unwrap() == bytes[2 * CHUNK_SIZE as usize..]);
    assert!(lib.read_chunk(&v.id, 3).is_err());
    // Nothing the size of the video was written anywhere in Hearth's folder.
    let kept: u64 = walk(&data).iter().sum();
    assert!(kept < 4096, "kept {kept} bytes");

    // The same file again only renames it.
    let again = lib.add(&file, "Hills", 90.0, &[]).unwrap();
    assert_eq!(again.id, v.id);
    assert_eq!(lib.list().len(), 1);

    // Remembered across restarts.
    let reopened = Library::open(&data).unwrap();
    assert_eq!(reopened.info(&v.id).unwrap().title, "Hills");
    assert_eq!(reopened.shareable().len(), 1);

    // Moved away: missing, not shared, can't be read.
    let moved = root.join("videos").join("moved.mp4");
    std::fs::rename(&file, &moved).unwrap();
    assert_eq!(reopened.info(&v.id).unwrap().status, "missing");
    assert!(reopened.shareable().is_empty());
    assert!(reopened.read_chunk(&v.id, 0).is_err());
    std::fs::rename(&moved, &file).unwrap();
    assert_eq!(reopened.info(&v.id).unwrap().status, "ready");

    // Removing it from Hearth leaves the file alone.
    assert!(reopened.remove(&v.id).unwrap());
    assert!(!reopened.remove(&v.id).unwrap());
    assert!(reopened.list().is_empty());
    assert_eq!(std::fs::read(&file).unwrap(), bytes);
    std::fs::remove_dir_all(&root).ok();
}

fn walk(dir: &std::path::Path) -> Vec<u64> {
    let mut out = vec![];
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if e.path().is_dir() {
            out.extend(walk(&e.path()));
        } else {
            out.push(e.metadata().unwrap().len());
        }
    }
    out
}
