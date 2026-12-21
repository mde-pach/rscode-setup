pub struct Rect {
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn area(&self) -> f64 {
        self.width * self.height
    }

    pub fn perimeter(&self) -> f64 {
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn perimeter() {
        assert_eq!(super::Rect { width: 2.0, height: 3.0 }.perimeter(), 10.0);
    }
}
