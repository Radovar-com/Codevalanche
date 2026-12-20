#[test]
fn common_labels_use_icu_collation_instead_of_utf8_byte_order(){let mut values=vec!["Z","a","ä","A","b","B","10","2","é","e\u{301}"];values.sort_by(|left,right|super::compare(left,right));assert_eq!(values,vec!["10","2","a","A","ä","b","B","é","e\u{301}","Z"]);assert_eq!(super::compare("é","e\u{301}"),std::cmp::Ordering::Equal);}
#[test]
fn installed_versions_keep_numeric_base_collation(){assert_eq!(super::compare_numeric_base("1.10","1.2"),std::cmp::Ordering::Greater);assert_eq!(super::compare_numeric_base("Édition2","edition2"),std::cmp::Ordering::Equal);}
