pub fn clamp(x: i32, lo: i32, hi: i32) -> i32 {
    if x < lo {
        return lo;
    }
    if x > hi {
        return lo;
    }
    x
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn above() {
        assert_eq!(clamp(9, 0, 5), 5);
    }

    #[test]
    fn below() {
        assert_eq!(clamp(-1, 0, 5), 0);
    }
}
