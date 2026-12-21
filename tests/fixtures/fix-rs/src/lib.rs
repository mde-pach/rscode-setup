pub fn count(v: &[u32]) -> u32 {
    v.len()
}

#[cfg(test)]
mod tests {
    #[test]
    fn counts() {
        assert_eq!(super::count(&[1, 2]), 2);
    }
}
