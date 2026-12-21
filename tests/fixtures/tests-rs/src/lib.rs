pub fn add(a: u32, b: u32) -> u32 {
    a + b
}

#[cfg(test)]
mod tests {
    #[test]
    fn ok() {
        assert_eq!(super::add(1, 1), 2);
    }

    #[test]
    fn broken() {
        assert_eq!(super::add(1, 1), 3);
    }
}
