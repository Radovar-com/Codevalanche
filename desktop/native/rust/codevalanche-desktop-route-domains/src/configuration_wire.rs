// Private to the four Studio configuration writers. Each module supplies
// its native Node, text and object constructors (including lossless UTF-16).
pub(super) trait Field {
    fn write(self) -> Node;
    #[cfg(test)]
    fn schema() -> serde_json::Value;
}

macro_rules! field {
    ($ty:ty, $encode:expr, $schema:expr) => {
        impl Field for $ty {
            fn write(self) -> Node {
                ($encode)(self)
            }
            #[cfg(test)]
            fn schema() -> serde_json::Value {
                $schema
            }
        }
    };
}

pub(super) struct Flag<const B: bool>;
impl<const B: bool> Field for Flag<B> {
    fn write(self) -> Node {
        Node::Bool(B)
    }
    #[cfg(test)]
    fn schema() -> serde_json::Value {
        serde_json::json!({"const":B})
    }
}

impl<T: Field> Field for Option<T> {
    fn write(self) -> Node {
        self.map_or(Node::Null, Field::write)
    }
    #[cfg(test)]
    fn schema() -> serde_json::Value {
        serde_json::json!({"anyOf":[T::schema(),{"type":"null"}]})
    }
}

fn member<T: Field>(fields: &mut Vec<(&'static str, Node)>, key: &'static str, field: T) {
    let value = field.write();
    #[cfg(test)]
    let (key, value) = match probe::writing(key) {
        Some(0) => ("__renamed", value),
        Some(1) => return,
        Some(2) => (
            key,
            if [true, false]
                .into_iter()
                .any(|b| probe::accepts(&T::schema(), &serde_json::Value::Bool(b)))
            {
                text("wrong-type")
            } else {
                Node::Bool(false)
            },
        ),
        _ => (key, value),
    };
    fields.push((key, value));
}

// Option<T> on the left of the separator writes an explicit null. Only
// members in the optional group can be entirely absent from the message.
macro_rules! record {
    ($name:ident { $($field:ident: $ty:ty => $key:literal,)+ }
        $(optional { $($opt:ident: $inner:ty => $extra:literal,)+ })?) => {
        pub(super) struct $name {
            $(pub(super) $field: $ty,)+
            $($(pub(super) $opt: Option<$inner>,)+)?
        }
        impl Field for $name {
            fn write(self) -> Node {
                let mut fields = Vec::new();
                $(member(&mut fields, $key, self.$field);)+
                $($(if let Some(value) = self.$opt { member(&mut fields, $extra, value); })+)?
                object(fields)
            }
            #[cfg(test)]
            fn schema() -> serde_json::Value {
                serde_json::json!({
                    "type":"object", "additionalProperties":false,
                    "required":[$($key),+],
                    "properties":{ $($key: <$ty as Field>::schema(),)+ $($($extra: <$inner as Field>::schema(),)+)? }
                })
            }
        }
    }
}

#[cfg(test)]
pub(super) mod probe {
    include!("configuration_tests/probe.rs");
}
