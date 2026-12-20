use std::{
    cell::Cell,
    io::{Cursor, Read},
    rc::Rc,
};
struct CountingReader {
    source: Cursor<Vec<u8>>,
    calls: Rc<Cell<usize>>,
}
impl Read for CountingReader {
    fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
        self.calls.set(self.calls.get() + 1);
        self.source.read(output)
    }
}

#[test]
fn model_json_uses_bulk_reads_instead_of_one_file_read_per_byte() {
    let input =
        serde_json::to_vec(&serde_json::json!({"values":[1,2,3],"padding":"x".repeat(5000)}))
            .unwrap();
    let calls = Rc::new(Cell::new(0));
    let reader = CountingReader {
        source: Cursor::new(input),
        calls: calls.clone(),
    };
    let value: serde_json::Value = super::read_model_json(reader).unwrap();
    assert_eq!(value["padding"].as_str().unwrap().len(), 5000);
    assert!(
        calls.get() < 10,
        "A model config supported bulk reads but was read {} times",
        calls.get()
    );
}
