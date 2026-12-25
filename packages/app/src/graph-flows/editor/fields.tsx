import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SelectField, type SelectFieldOption } from "@/components/ui/select-field";
import { Switch } from "@/components/ui/switch";

interface FieldFrame {
  label: string;
  hint?: string;
  readOnly: boolean;
  testID?: string;
}

/** A text field that writes every keystroke into the flow. Give it a key that changes on undo. */
export function TextField({
  value,
  onChange,
  multiline = false,
  mono = false,
  placeholder,
  maxLength,
  label,
  hint,
  readOnly,
  testID,
  onBlur,
}: FieldFrame & {
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  multiline?: boolean;
  mono?: boolean;
  placeholder?: string;
  maxLength?: number;
}) {
  return (
    <Field label={label} hint={hint}>
      <FormTextInput
        initialValue={value}
        onChangeText={onChange}
        onBlur={onBlur}
        editable={!readOnly}
        multiline={multiline}
        placeholder={placeholder}
        maxLength={maxLength}
        autoCapitalize={mono ? "none" : undefined}
        autoCorrect={!mono}
        style={fieldStyle(multiline, mono)}
        testID={testID}
      />
    </Field>
  );
}

function fieldStyle(multiline: boolean, mono: boolean) {
  if (multiline) return styles.multiline;
  return mono ? styles.mono : undefined;
}

/** A whole number above zero, or null when the field is empty. Anything else is not taken over. */
export function NumberField({
  value,
  onChange,
  max,
  ...frame
}: FieldFrame & {
  value: number | null;
  onChange: (value: number | null) => void;
  max?: number;
  placeholder?: string;
}) {
  const change = useCallback(
    (text: string) => {
      const digits = text.replace(/\D+/gu, "");
      const number = digits ? Math.min(Number(digits), max ?? Number.MAX_SAFE_INTEGER) : null;
      onChange(number);
    },
    [max, onChange],
  );
  return <TextField {...frame} value={value === null ? "" : String(value)} onChange={change} />;
}

/** Words separated by commas. `clean` turns each into one the format accepts. */
export function WordsField({
  value,
  onChange,
  clean = trimmed,
  ...frame
}: FieldFrame & {
  value: readonly string[];
  onChange: (value: string[]) => void;
  clean?: (word: string) => string;
  placeholder?: string;
}) {
  const change = useCallback(
    (text: string) => onChange([...new Set(text.split(",").map(clean).filter(Boolean))]),
    [clean, onChange],
  );
  return <TextField {...frame} value={value.join(", ")} onChange={change} />;
}

function trimmed(word: string): string {
  return word.trim().slice(0, 60);
}

/** The nearest name the format accepts for a value: `Test results` becomes `test_results`. */
export function valueName(word: string): string {
  return word
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^[^a-z]+/u, "")
    .slice(0, 60);
}

export function ChoiceField<Value extends string>({
  value,
  options,
  onChange,
  placeholder = "",
  emptyText = "",
  label,
  hint,
  readOnly,
  testID,
}: FieldFrame & {
  value: Value;
  options: readonly { value: Value; label: string; description?: string }[];
  onChange: (value: Value) => void;
  placeholder?: string;
  emptyText?: string;
}) {
  const choices = useMemo<SelectFieldOption<Value>[]>(
    () => options.map((option) => ({ id: option.value || "none", ...option })),
    [options],
  );
  const chosen = options.find((option) => option.value === value);
  const label_ = chosen?.label ?? value;
  const display = useMemo(() => (label_ ? { label: label_ } : null), [label_]);
  return (
    <SelectField
      label={label}
      hint={hint}
      value={value}
      selectedDisplay={display}
      options={choices}
      onChange={onChange}
      placeholder={placeholder}
      emptyText={emptyText}
      disabled={readOnly}
      searchable={options.length > 8}
      testID={testID}
    />
  );
}

export function SwitchField({
  label,
  hint,
  value,
  onChange,
  readOnly,
}: FieldFrame & { value: boolean; onChange: (value: boolean) => void }) {
  return (
    <View style={styles.switchRow}>
      <View style={styles.grow}>
        <Text style={styles.label}>{label}</Text>
        {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      </View>
      <Switch
        value={value}
        onValueChange={onChange}
        disabled={readOnly}
        accessibilityLabel={label}
      />
    </View>
  );
}

/** Words that are each on or off, such as the outcomes that go round again. */
export function MarksField({
  label,
  hint,
  words,
  marked,
  onChange,
  readOnly,
}: FieldFrame & {
  words: readonly string[];
  marked: readonly string[];
  onChange: (marked: string[]) => void;
}) {
  const toggle = useCallback(
    (word: string) =>
      onChange(
        marked.includes(word) ? marked.filter((entry) => entry !== word) : [...marked, word],
      ),
    [marked, onChange],
  );
  return (
    <Field label={label} hint={hint}>
      <View style={styles.marks}>
        {words.map((word) => (
          <Mark
            key={word}
            word={word}
            on={marked.includes(word)}
            toggle={toggle}
            readOnly={readOnly}
          />
        ))}
      </View>
    </Field>
  );
}

const PRESSED = { selected: true };
const NOT_PRESSED = { selected: false };

function Mark({
  word,
  on,
  toggle,
  readOnly,
}: {
  word: string;
  on: boolean;
  toggle: (word: string) => void;
  readOnly: boolean;
}) {
  const press = useCallback(() => toggle(word), [toggle, word]);
  return (
    <Button
      size="sm"
      variant={on ? "default" : "outline"}
      onPress={press}
      disabled={readOnly}
      accessibilityState={on ? PRESSED : NOT_PRESSED}
    >
      {word}
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  multiline: { minHeight: 120, textAlignVertical: "top" },
  mono: { fontFamily: theme.fontFamily.mono },
  switchRow: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  grow: { flex: 1, minWidth: 0 },
  label: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  marks: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
}));
