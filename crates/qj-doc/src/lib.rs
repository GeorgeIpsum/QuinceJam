//! The QuinceJam board document: a typed wrapper over a Loro CRDT document.

use loro::{ExportMode, LoroDoc, LoroError};

/// Version of the board document schema this crate reads and writes.
pub const SCHEMA_VERSION: u32 = 0;

/// One board, backed by one [`LoroDoc`].
#[derive(Default)]
pub struct BoardDoc {
    doc: LoroDoc,
}

impl BoardDoc {
    /// Creates an empty board.
    pub fn new() -> Self {
        Self::default()
    }

    /// Loads a board from bytes written by [`BoardDoc::export_snapshot`].
    pub fn from_snapshot(bytes: &[u8]) -> Result<Self, LoroError> {
        Ok(Self {
            doc: LoroDoc::from_snapshot(bytes)?,
        })
    }

    /// Encodes the full state and history of the board.
    ///
    /// # Panics
    ///
    /// Panics if Loro cannot parse a block of the history it holds, instead of
    /// returning a snapshot with changes missing.
    pub fn export_snapshot(&self) -> Vec<u8> {
        self.doc
            .export(ExportMode::Snapshot)
            .expect("the board history should be parsable")
    }

    /// The underlying Loro document.
    pub fn loro(&self) -> &LoroDoc {
        &self.doc
    }
}

#[cfg(feature = "wasm")]
mod wasm {
    use wasm_bindgen::prelude::wasm_bindgen;

    /// [`crate::SCHEMA_VERSION`] for JavaScript callers.
    #[wasm_bindgen(js_name = schemaVersion)]
    pub fn schema_version() -> u32 {
        crate::SCHEMA_VERSION
    }
}
