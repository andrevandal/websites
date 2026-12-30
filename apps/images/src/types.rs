//! Data shared by the HTTP side and the transform side.

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Format {
    Jpeg,
    Png,
    Webp,
    Avif,
    Gif,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    Stretch,
    #[default]
    Max,
    Pad,
    Crop,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Scale {
    #[default]
    Down,
    Both,
    Canvas,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Flip {
    #[default]
    None,
    /// Top to bottom.
    X,
    /// Left to right.
    Y,
    Xy,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Modifiers {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub mode: Mode,
    pub scale: Scale,
    /// `None` is `auto`.
    pub format: Option<Format>,
    pub quality: Option<u8>,
    /// A multiple of 90 from -270 to 270.
    pub rotate: Option<i32>,
    pub flip: Flip,
    pub brightness: Option<f64>,
    pub saturation: Option<f64>,
    pub filter: Option<String>,
    /// 0 to 9.
    pub compression: Option<u8>,
}
