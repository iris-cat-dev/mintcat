use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use unreal_asset::{
    containers::{NameMap, SharedResource},
    properties::{
        array_property::ArrayProperty,
        int_property::BytePropertyValue,
        object_property::{SoftObjectPath, SoftObjectProperty, TopLevelAssetPath},
        soft_path_property::SoftObjectPathPropertyValue,
        Property,
    },
    types::FName,
};

const MAX_STRING: usize = 4096;
const MAX_SOFT_ARRAY: usize = 1024;

pub(super) fn name(value: &FName) -> String {
    let number = value.get_number();
    if number > 0 {
        value.get_content(|base| format!("{base}_{}", number - 1))
    } else {
        value.get_owned_content()
    }
}

fn soft_array(array: &ArrayProperty) -> bool {
    // The declared inner type is the only type evidence for an empty TArray.
    array
        .array_type
        .as_ref()
        .is_some_and(|ty| ty == "SoftObjectProperty")
        && array
            .value
            .iter()
            .all(|p| matches!(p, Property::SoftObjectProperty(_)))
}

fn soft_value(path: &SoftObjectPath) -> Option<String> {
    let mut value = name(&path.asset_path.asset_name);
    if let Some(sub) = path.sub_path_string.as_deref().filter(|s| !s.is_empty()) {
        if value.len() + 1 + sub.len() > MAX_STRING {
            return None;
        }
        value.push(':');
        value.push_str(sub);
    }
    (value.len() <= MAX_STRING).then_some(value)
}

fn soft_values(array: &ArrayProperty) -> Option<Value> {
    if array.value.len() > MAX_SOFT_ARRAY {
        return None;
    }
    let mut values = Vec::new();
    let mut remaining = MAX_STRING;
    for property in &array.value {
        let Property::SoftObjectProperty(object) = property else {
            return None;
        };
        let value = soft_value(&object.value)?;
        remaining = remaining.checked_sub(value.len() + 3)?;
        values.push(Value::String(value));
    }
    Some(Value::Array(values))
}

fn string_value(text: Option<&str>) -> Option<Value> {
    match text {
        Some(s) if s.len() > MAX_STRING => None,
        _ => Some(json!(text)),
    }
}

fn path_description(path: &SoftObjectPathPropertyValue) -> (bool, Option<Value>) {
    match path {
        SoftObjectPathPropertyValue::New(path) => (true, soft_value(path).map(Value::String)),
        SoftObjectPathPropertyValue::Old(text) => (false, string_value(text.as_deref())),
    }
}

pub(super) fn describe(property: &Property, item: &mut Value, can_edit: bool) {
    use Property::*;
    let (editable, value) = match property {
        BoolProperty(p) => (true, Some(p.value.into())),
        Int8Property(p) => (true, Some(p.value.into())),
        Int16Property(p) => (true, Some(p.value.into())),
        IntProperty(p) => (true, Some(p.value.into())),
        Int64Property(p) => (true, Some(p.value.into())),
        UInt16Property(p) => (true, Some(p.value.into())),
        UInt32Property(p) => (true, Some(p.value.into())),
        UInt64Property(p) => (true, Some(p.value.into())),
        ByteProperty(p) => match &p.value {
            BytePropertyValue::Byte(n) => (true, Some((*n).into())),
            BytePropertyValue::FName(n) => (false, Some(name(n).into())),
        },
        FloatProperty(p) => (true, p.value.0.is_finite().then(|| p.value.0.into())),
        DoubleProperty(p) => (true, p.value.0.is_finite().then(|| p.value.0.into())),
        StrProperty(p) => (true, string_value(p.value.as_deref())),
        NameProperty(p) => (true, Some(name(&p.value).into())),
        ObjectProperty(p) => (true, Some(p.value.index.into())),
        SoftObjectProperty(p) => (true, soft_value(&p.value).map(Value::String)),
        SoftObjectPathProperty(p) => path_description(&p.value),
        SoftClassPathProperty(p) => path_description(&p.value),
        SoftAssetPathProperty(p) => path_description(&p.value),
        StringAssetReferenceProperty(p) => path_description(&p.value),
        TextProperty(p) => (false, string_value(p.value.as_deref())),
        AssetObjectProperty(p) => (false, string_value(p.value.as_deref())),
        EnumProperty(p) => (false, Some(json!(p.value.as_ref().map(name)))),
        ArrayProperty(array) => {
            item["innerType"] = json!(array.array_type.as_ref().map(name));
            item["length"] = array.value.len().into();
            if soft_array(array) {
                (true, soft_values(array))
            } else {
                (false, Some(Value::Null))
            }
        }
        StructProperty(structure) => {
            item["structType"] = json!(structure.struct_type.as_ref().map(name));
            item["length"] = structure.value.len().into();
            (false, Some(Value::Null))
        }
        _ => (false, Some(Value::Null)),
    };
    item["editable"] = (can_edit && editable).into();
    if value.is_none() {
        item["truncated"] = true.into();
    }
    item["value"] = value.unwrap_or(Value::Null);
}

fn integer<T: TryFrom<i128>>(value: &Value) -> Result<T> {
    let n = value
        .as_i64()
        .map(i128::from)
        .or_else(|| value.as_u64().map(i128::from))
        .context("expected a JSON integer")?;
    T::try_from(n)
        .map_err(|_| anyhow::anyhow!("integer outside {} range", std::any::type_name::<T>()))
}

fn number(value: &Value) -> Result<f64> {
    value
        .as_f64()
        .filter(|n| n.is_finite())
        .context("expected a finite JSON number")
}

fn text(value: &Value) -> Result<&str> {
    let text = value.as_str().context("expected a JSON string")?;
    ensure!(
        text.len() <= MAX_STRING && !text.contains('\0'),
        "string exceeds {MAX_STRING} bytes or contains NUL"
    );
    Ok(text)
}

fn add_name(names: &mut SharedResource<NameMap>, text: &str) -> Result<FName> {
    ensure!(
        !text.is_empty()
            && !text.chars().any(char::is_control)
            && text.encode_utf16().count() < 1024,
        "expected a nonempty FName with at most 1023 UTF-16 units and no control characters"
    );
    Ok(names.get_mut().add_fname(text))
}

fn parse_soft(value: &Value, names: &mut SharedResource<NameMap>) -> Result<SoftObjectPath> {
    let text = text(value)?;
    let (asset, sub) = match text.split_once(':') {
        Some((asset, sub)) => (asset, Some(sub)),
        None => (text, None),
    };
    if text != "None" {
        let (package, object) = asset
            .split_once('.')
            .context("expected /Mount/Package.Object[:SubObject] or None")?;
        let package = package
            .strip_prefix('/')
            .context("soft path must start with a mount point")?;
        ensure!(
            package.contains('/')
                && package.split('/').all(|part| !part.is_empty())
                && !object.is_empty()
                && !object.contains(['/', '.'])
                && sub.map_or(true, |s| !s.is_empty() && !s.contains(['/', ':']))
                && !text.contains(['\\', '"', '\'', '*', '?', '|', '<', '>'])
                && !text.chars().any(|c| c.is_control() || c.is_whitespace()),
            "invalid Unreal soft object path; expected /Mount/Package.Object[:SubObject] or None"
        );
    }
    Ok(SoftObjectPath {
        asset_path: TopLevelAssetPath::new(None, add_name(names, asset)?),
        sub_path_string: sub.map(str::to_owned),
    })
}

fn assign_path(
    path: &mut SoftObjectPathPropertyValue,
    value: &Value,
    names: &mut SharedResource<NameMap>,
) -> Result<()> {
    let SoftObjectPathPropertyValue::New(path) = path else {
        bail!("legacy soft paths are read-only")
    };
    *path = parse_soft(value, names)?;
    Ok(())
}

fn assign_array(
    array: &mut ArrayProperty,
    value: &Value,
    names: &mut SharedResource<NameMap>,
) -> Result<()> {
    let elements = value
        .as_array()
        .context("expected an array of soft object path strings")?;
    ensure!(
        elements.len() <= MAX_SOFT_ARRAY,
        "soft object array exceeds {MAX_SOFT_ARRAY} entries"
    );
    array.value.clear();
    array.value.reserve(elements.len());
    for (i, entry) in elements.iter().enumerate() {
        let value = parse_soft(entry, names)
            .with_context(|| format!("invalid soft object at index {i}"))?;
        // These are headerless values. Reproduce the parser's synthetic names
        // and ancestry so the complete property tree can be compared on reload.
        array.value.push(
            SoftObjectProperty {
                name: FName::new_dummy(i.to_string(), i32::MIN),
                ancestry: array.ancestry.clone(),
                property_guid: None,
                duplication_index: 0,
                value,
            }
            .into(),
        );
    }
    Ok(())
}

pub(super) fn assign(
    property: &mut Property,
    value: &Value,
    names: &mut SharedResource<NameMap>,
) -> Result<()> {
    use Property::*;
    match property {
        BoolProperty(p) => p.value = value.as_bool().context("expected a JSON boolean")?,
        Int8Property(p) => p.value = integer(value)?,
        Int16Property(p) => p.value = integer(value)?,
        IntProperty(p) => p.value = integer(value)?,
        Int64Property(p) => p.value = integer(value)?,
        UInt16Property(p) => p.value = integer(value)?,
        UInt32Property(p) => p.value = integer(value)?,
        UInt64Property(p) => p.value = integer(value)?,
        ByteProperty(p) => match &mut p.value {
            BytePropertyValue::Byte(n) => *n = integer(value)?,
            BytePropertyValue::FName(_) => bail!("enum bytes are read-only"),
        },
        FloatProperty(p) => {
            let n = number(value)?;
            let f = n as f32;
            ensure!(
                f.is_finite() && (f != 0.0 || n == 0.0),
                "number outside f32 range"
            );
            p.value.0 = f;
        }
        DoubleProperty(p) => p.value.0 = number(value)?,
        StrProperty(p) => p.value = Some(text(value)?.to_owned()),
        NameProperty(p) => p.value = add_name(names, text(value)?)?,
        ObjectProperty(p) => p.value.index = integer(value)?,
        SoftObjectProperty(p) => p.value = parse_soft(value, names)?,
        SoftObjectPathProperty(p) => assign_path(&mut p.value, value, names)?,
        SoftClassPathProperty(p) => assign_path(&mut p.value, value, names)?,
        SoftAssetPathProperty(p) => assign_path(&mut p.value, value, names)?,
        StringAssetReferenceProperty(p) => assign_path(&mut p.value, value, names)?,
        ArrayProperty(array) if soft_array(array) => assign_array(array, value, names)?,
        _ => bail!("property is read-only"),
    }
    Ok(())
}
