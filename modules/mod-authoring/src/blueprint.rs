use std::{
    fmt::{self, Write},
    io::{Cursor, SeekFrom},
    path::Path,
};

use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use unreal_asset::{
    containers::Chain,
    exports::{Export, ExportBaseTrait},
    kismet::{
        EBlueprintTextLiteralType, ExTextConst, KismetExpression as Expr,
        KismetExpressionDataTrait, KismetExpressionTrait, KismetPropertyPointer,
    },
    reader::{ArchiveTrait, RawReader, RawWriter},
    types::{FName, PackageIndex},
    Asset,
};

use crate::{page_iter, read_asset};

type Blueprint = Asset<Cursor<Vec<u8>>>;

pub(crate) fn analyze(
    input: &Path,
    function: Option<&str>,
    offset: usize,
    limit: usize,
) -> Result<Value> {
    let asset = read_asset(input)?;
    let functions = asset.asset_data.exports.iter().filter_map(|export| {
        let Export::FunctionExport(f) = export else {
            return None;
        };
        Some((&f.get_base_export().object_name, &f.struct_export))
    });
    let Some(function) = function else {
        let total = functions.clone().count();
        let items = functions.skip(offset).map(|(name, body)| {
            json!({
                "name": Name(name).to_string(),
                "instructionCount": body.script_bytecode.as_ref().map(Vec::len),
                "bytecodeSize": body.script_bytecode_size,
            })
        });
        return page_iter(total, items, offset, limit);
    };

    let mut matches = functions.filter(|(name, _)| {
        if name.get_number() == 0 {
            name.get_content(|s| s == function)
        } else {
            Name(name).to_string() == function
        }
    });
    let (_, body) = matches
        .next()
        .context("Blueprint function not found; list functions for exact names")?;
    ensure!(
        matches.next().is_none(),
        "ambiguous Blueprint function name"
    );
    let code = body
        .script_bytecode
        .as_deref()
        .context("could not decode this function's UE4.27 Kismet bytecode")?;
    let addresses = instruction_offsets(&asset, code, body.script_bytecode_size)?;
    let items = code.iter().enumerate().skip(offset).map(|(index, expr)| {
        let mut opcode = format!("{:?}", expr.get_token());
        opcode.replace_range(..2, "EX_");
        let mut operands = Operands {
            asset: &asset,
            text: String::new(),
            depth: 0,
        };
        if operands.render(expr).is_err() {
            operands.text.push('…');
        }
        let mut item = json!({
            "offset": addresses[index],
            "successors": successors(expr, &addresses, index),
        });
        item["opcode"] = Value::String(opcode);
        item["operands"] = Value::String(operands.text);
        item
    });
    page_iter(code.len(), items, offset, limit)
}

// Kismet jumps use VM addresses, not offsets in the .uexp. Use the same size
// accounting as splice, without taking the bytecode or rebasing switch labels.
fn instruction_offsets(asset: &Blueprint, code: &[Expr], expected: i32) -> Result<Vec<usize>> {
    let mut scratch = Cursor::new(Vec::new());
    let mut writer = RawWriter::new(
        &mut scratch,
        asset.get_object_version(),
        asset.get_object_version_ue5(),
        false,
        asset.get_name_map(),
    );
    let mut addresses = Vec::with_capacity(code.len());
    let mut address = 0;
    for expr in code {
        addresses.push(address);
        writer.seek(SeekFrom::Start(0))?;
        address +=
            Expr::write(expr, &mut writer).context("cannot determine Kismet instruction size")?;
    }
    ensure!(
        usize::try_from(expected) == Ok(address),
        "Kismet bytecode size mismatch: decoded {address} VM bytes, expected {expected}"
    );
    Ok(addresses)
}

fn successors(expr: &Expr, addresses: &[usize], index: usize) -> Vec<Value> {
    use Expr::*;

    let edge = |kind: &str, target: Option<usize>| {
        let status = match target {
            Some(address) if addresses.binary_search(&address).is_ok() => "resolved",
            _ => "unresolved",
        };
        json!({ "kind": kind, "target": target, "status": status })
    };
    let dynamic = |kind: &str| json!({ "kind": kind, "target": null, "status": "dynamic" });
    let next = addresses.get(index + 1).copied();
    match expr {
        ExEndOfScript(_) | ExReturn(_) => Vec::new(),
        ExJump(e) => vec![edge("jump", Some(e.code_offset as usize))],
        ExJumpIfNot(e) => vec![
            edge("true", next),
            edge("false", Some(e.code_offset as usize)),
        ],
        ExComputedJump(e) => vec![match e.code_offset_expression.as_ref() {
            ExIntZero(_) => edge("computed", Some(0)),
            ExIntOne(_) => edge("computed", Some(1)),
            ExIntConst(n) => edge("computed", usize::try_from(n.value).ok()),
            ExIntConstByte(n) => edge("computed", Some(n.value as usize)),
            ExSkipOffsetConst(n) => edge("computed", Some(n.value as usize)),
            _ => dynamic("computed"),
        }],
        // Push schedules a continuation; it does not immediately jump there.
        // At a pop, the active stack depends on the path taken to this point.
        ExPushExecutionFlow(e) => vec![
            edge("fallthrough", next),
            edge("continuation", Some(e.pushing_address as usize)),
        ],
        ExPopExecutionFlow(_) => vec![dynamic("pop")],
        ExPopExecutionFlowIfNot(_) => vec![edge("true", next), dynamic("popIfFalse")],
        _ => vec![edge("fallthrough", next)],
    }
}

struct Name<'a>(&'a FName);

impl fmt::Display for Name<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.get_content(|s| f.write_str(s))?;
        let number = self.0.get_number();
        if number > 0 {
            write!(f, "_{}", number - 1)?;
        }
        Ok(())
    }
}

// Stream into a single bounded string so even a huge literal or collection
// doesn't need a second tree of strings just to show one instruction.
struct Operands<'a> {
    asset: &'a Blueprint,
    text: String,
    depth: usize,
}

impl Write for Operands<'_> {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        let mut remaining = 2048 - self.text.len();
        if s.len() > remaining {
            while !s.is_char_boundary(remaining) {
                remaining -= 1;
            }
            self.text.push_str(&s[..remaining]);
            return Err(fmt::Error);
        }
        self.text.push_str(s);
        Ok(())
    }
}

impl Operands<'_> {
    fn object(&mut self, index: PackageIndex, depth: usize) -> fmt::Result {
        if index.index == 0 {
            return self.write_str("None");
        }
        if depth == 8 {
            return self.write_str("…");
        }
        let pos = index.index.unsigned_abs() as usize - 1;
        let entry = if index.is_import() {
            self.asset
                .imports
                .get(pos)
                .map(|i| (i.outer_index, &i.object_name))
        } else {
            self.asset.asset_data.exports.get(pos).map(|e| {
                let base = e.get_base_export();
                (base.outer_index, &base.object_name)
            })
        };
        let Some((outer, name)) = entry else {
            return write!(self, "<unresolved #{}>", index.index);
        };
        if outer.index != 0 {
            self.object(outer, depth + 1)?;
            self.write_char('.')?;
        }
        write!(self, "{}", Name(name))
    }

    fn property(&mut self, ptr: &KismetPropertyPointer) -> fmt::Result {
        if let Some(field) = &ptr.new {
            if field.path.is_empty() {
                return self.object(field.resolved_owner, 0);
            }
            for (i, name) in field.path.iter().enumerate() {
                if i != 0 {
                    self.write_char('.')?;
                }
                write!(self, "{}", Name(name))?;
            }
            Ok(())
        } else {
            self.object(ptr.old.unwrap_or_default(), 0)
        }
    }

    fn nested(&mut self, expr: &Expr) -> fmt::Result {
        if self.depth == 32 {
            return self.write_str("…");
        }
        self.depth += 1;
        write!(self, "{:?}(", expr.get_token())?;
        self.render(expr)?;
        self.depth -= 1;
        self.write_char(')')
    }

    fn pair(&mut self, a: &Expr, separator: &str, b: &Expr) -> fmt::Result {
        self.nested(a)?;
        self.write_str(separator)?;
        self.nested(b)
    }

    fn list(&mut self, items: &[Expr]) -> fmt::Result {
        self.write_char('(')?;
        for (i, expr) in items.iter().enumerate() {
            if i != 0 {
                self.write_str(", ")?;
            }
            self.nested(expr)?;
        }
        self.write_char(')')
    }

    fn call(&mut self, target: PackageIndex, args: &[Expr]) -> fmt::Result {
        self.object(target, 0)?;
        self.list(args)
    }

    fn cast(&mut self, class: PackageIndex, target: &Expr) -> fmt::Result {
        self.object(class, 0)?;
        self.write_str(", ")?;
        self.nested(target)
    }

    // FScriptText's fields are private. Its public writer preserves the tag
    // and nested string expressions (including Unicode and localization keys).
    fn text_literal(&mut self, text: &ExTextConst) -> fmt::Result {
        use EBlueprintTextLiteralType::*;
        let mut scratch = Cursor::new(Vec::new());
        let version = self.asset.get_object_version();
        let version5 = self.asset.get_object_version_ue5();
        let mut writer = RawWriter::new(
            &mut scratch,
            version,
            version5,
            false,
            self.asset.get_name_map(),
        );
        text.write(&mut writer).map_err(|_| fmt::Error)?;
        let (&tag, mut bytes) = scratch.get_ref().split_first().ok_or(fmt::Error)?;
        let fields: &[&str] =
            match EBlueprintTextLiteralType::try_from(tag).map_err(|_| fmt::Error)? {
                Empty => return self.write_str("\"\""),
                LocalizedText => &["source", "key", "namespace"],
                InvariantText => &["invariant"],
                LiteralString => &["literal"],
                StringTableEntry => {
                    let index = i32::from_le_bytes(
                        bytes
                            .get(..4)
                            .ok_or(fmt::Error)?
                            .try_into()
                            .map_err(|_| fmt::Error)?,
                    );
                    self.object(PackageIndex::new(index), 0)?;
                    self.write_str(", ")?;
                    bytes = &bytes[4..];
                    &["table", "key"]
                }
            };
        let mut reader = RawReader::new(
            Chain::new(Cursor::new(bytes), None),
            version,
            version5,
            false,
            self.asset.get_name_map(),
        );
        for (i, field) in fields.iter().enumerate() {
            if i != 0 {
                self.write_str(", ")?;
            }
            write!(self, "{field}=")?;
            let value = Expr::new(&mut reader).map_err(|_| fmt::Error)?;
            self.nested(&value)?;
        }
        Ok(())
    }

    fn render(&mut self, expr: &Expr) -> fmt::Result {
        use Expr::*;
        match expr {
            ExLocalVariable(e) => self.property(&e.variable),
            ExInstanceVariable(e) => self.property(&e.variable),
            ExDefaultVariable(e) => self.property(&e.variable),
            ExLocalOutVariable(e) => self.property(&e.variable),
            ExClassSparseDataVariable(e) => self.property(&e.variable),
            ExPropertyConst(e) => self.property(&e.property),
            ExFieldPathConst(e) => self.nested(&e.value),
            ExSoftObjectConst(e) => self.nested(&e.value),
            ExObjectConst(e) => self.object(e.value, 0),
            ExNameConst(e) => write!(self, "{}", Name(&e.value)),
            ExIntConst(e) => write!(self, "{}", e.value),
            ExInt64Const(e) => write!(self, "{}", e.value),
            ExUInt64Const(e) => write!(self, "{}", e.value),
            ExFloatConst(e) => write!(self, "{}", e.value.0),
            ExByteConst(e) => write!(self, "{}", e.value),
            ExIntConstByte(e) => write!(self, "{}", e.value),
            ExIntZero(_) => self.write_char('0'),
            ExIntOne(_) => self.write_char('1'),
            ExTrue(_) => self.write_str("true"),
            ExFalse(_) => self.write_str("false"),
            ExSelf(_) => self.write_str("self"),
            ExNoObject(_) | ExNoInterface(_) => self.write_str("None"),
            ExStringConst(e) => write!(self, "{:?}", e.value),
            ExUnicodeStringConst(e) => write!(self, "{:?}", e.value),
            ExTextConst(e) => self.text_literal(e),
            ExVectorConst(e) => write!(self, "X={}, Y={}, Z={}", e.value.x, e.value.y, e.value.z),
            ExRotationConst(e) => write!(
                self,
                "Pitch={}, Yaw={}, Roll={}",
                e.rotator.x, e.rotator.y, e.rotator.z
            ),
            ExTransformConst(e) => {
                let r = &e.value.rotation;
                let t = &e.value.translation;
                let s = &e.value.scale;
                write!(
                    self,
                    "rotation=({},{},{},{}), translation=({},{},{}), scale=({},{},{})",
                    r.x, r.y, r.z, r.w, t.x, t.y, t.z, s.x, s.y, s.z
                )
            }
            ExReturn(e) => self.nested(&e.return_expression),
            ExJump(e) => write!(self, "{}", e.code_offset),
            ExJumpIfNot(e) => {
                self.nested(&e.boolean_expression)?;
                write!(self, ", false -> {}", e.code_offset)
            }
            ExPushExecutionFlow(e) => write!(self, "{}", e.pushing_address),
            ExPopExecutionFlowIfNot(e) => self.nested(&e.boolean_expression),
            ExComputedJump(e) => self.nested(&e.code_offset_expression),
            ExSkipOffsetConst(e) => write!(self, "{}", e.value),
            ExSkip(e) => {
                write!(self, "skip={}, ", e.code_offset)?;
                self.nested(&e.skip_expression)
            }
            ExAssert(e) => {
                write!(self, "line={}, ", e.line_number)?;
                self.nested(&e.assert_expression)
            }
            ExSwitchValue(e) => {
                self.nested(&e.index_term)?;
                for case in &e.cases {
                    self.write_str(", case ")?;
                    self.pair(&case.case_index_value_term, " => ", &case.case_term)?;
                    write!(self, " (next={})", case.next_offset)?;
                }
                self.write_str(", default => ")?;
                self.nested(&e.default_term)?;
                write!(self, ", end={}", e.end_goto_offset)
            }
            ExLet(e) => self.pair(&e.variable, " = ", &e.expression),
            ExLetBool(e) => self.pair(&e.variable_expression, " = ", &e.assignment_expression),
            ExLetObj(e) => self.pair(&e.variable_expression, " = ", &e.assignment_expression),
            ExLetWeakObjPtr(e) => {
                self.pair(&e.variable_expression, " = ", &e.assignment_expression)
            }
            ExLetDelegate(e) => self.pair(&e.variable_expression, " = ", &e.assignment_expression),
            ExLetMulticastDelegate(e) => {
                self.pair(&e.variable_expression, " = ", &e.assignment_expression)
            }
            ExLetValueOnPersistentFrame(e) => {
                self.property(&e.destination_property)?;
                self.write_str(" = ")?;
                self.nested(&e.assignment_expression)
            }
            ExClassContext(e) => self.pair(&e.object_expression, ".", &e.context_expression),
            ExContext(e) => self.pair(&e.object_expression, ".", &e.context_expression),
            ExContextFailSilent(e) => self.pair(&e.object_expression, "?.", &e.context_expression),
            ExInterfaceContext(e) => self.nested(&e.interface_value),
            ExStructMemberContext(e) => {
                self.nested(&e.struct_expression)?;
                self.write_char('.')?;
                self.property(&e.struct_member_expression)
            }
            ExMetaCast(e) => self.cast(e.class_ptr, &e.target_expression),
            ExDynamicCast(e) => self.cast(e.class_ptr, &e.target_expression),
            ExCrossInterfaceCast(e) => self.cast(e.class_ptr, &e.target),
            ExObjToInterfaceCast(e) => self.cast(e.class_ptr, &e.target),
            ExInterfaceToObjCast(e) => self.cast(e.class_ptr, &e.target),
            ExPrimitiveCast(e) => {
                write!(self, "{:?}, ", e.conversion_type)?;
                self.nested(&e.target)
            }
            ExCallMath(e) => self.call(e.stack_node, &e.parameters),
            ExFinalFunction(e) => self.call(e.stack_node, &e.parameters),
            ExLocalFinalFunction(e) => self.call(e.stack_node, &e.parameters),
            ExVirtualFunction(e) => {
                write!(self, "{}", Name(&e.virtual_function_name))?;
                self.list(&e.parameters)
            }
            ExLocalVirtualFunction(e) => {
                write!(self, "{}", Name(&e.virtual_function_name))?;
                self.list(&e.parameters)
            }
            ExBindDelegate(e) => {
                self.pair(&e.delegate, " = ", &e.object_term)?;
                write!(self, ".{}", Name(&e.function_name))
            }
            ExInstanceDelegate(e) => write!(self, "{}", Name(&e.function_name)),
            ExAddMulticastDelegate(e) => self.pair(&e.delegate, " += ", &e.delegate_to_add),
            ExRemoveMulticastDelegate(e) => self.pair(&e.delegate, " -= ", &e.delegate_to_add),
            ExClearMulticastDelegate(e) => self.nested(&e.delegate_to_clear),
            ExCallMulticastDelegate(e) => {
                self.nested(&e.delegate)?;
                self.write_str(", ")?;
                self.call(e.stack_node, &e.parameters)
            }
            ExStructConst(e) => {
                self.object(e.struct_value, 0)?;
                self.list(&e.value)
            }
            ExArrayConst(e) => {
                self.property(&e.inner_property)?;
                self.list(&e.elements)
            }
            ExSetConst(e) => {
                self.property(&e.inner_property)?;
                self.list(&e.elements)
            }
            ExMapConst(e) => {
                self.property(&e.key_property)?;
                self.write_str(" => ")?;
                self.property(&e.value_property)?;
                self.list(&e.elements)
            }
            ExSetArray(e) => {
                if let Some(property) = &e.assigning_property {
                    self.nested(property)?;
                } else if let Some(index) = e.array_inner_prop {
                    self.object(index, 0)?;
                }
                self.write_str(" = ")?;
                self.list(&e.elements)
            }
            ExSetSet(e) => {
                self.nested(&e.set_property)?;
                self.write_str(" = ")?;
                self.list(&e.elements)
            }
            ExSetMap(e) => {
                self.nested(&e.map_property)?;
                self.write_str(" = ")?;
                self.list(&e.elements)
            }
            ExArrayGetByRef(e) => {
                self.pair(&e.array_variable, "[", &e.array_index)?;
                self.write_char(']')
            }
            ExInstrumentationEvent(e) => {
                write!(self, "{:?}", e.event_type)?;
                if let Some(name) = &e.event_name {
                    write!(self, ", {}", Name(name))?;
                }
                Ok(())
            }
            ExNothing(_)
            | ExEndParmValue(_)
            | ExEndFunctionParms(_)
            | ExEndStructConst(_)
            | ExEndArray(_)
            | ExEndSet(_)
            | ExEndMap(_)
            | ExEndSetConst(_)
            | ExEndMapConst(_)
            | ExEndArrayConst(_)
            | ExDeprecatedOp4A(_)
            | ExPopExecutionFlow(_)
            | ExBreakpoint(_)
            | ExEndOfScript(_)
            | ExWireTracepoint(_)
            | ExTracepoint(_) => Ok(()),
        }
    }
}
