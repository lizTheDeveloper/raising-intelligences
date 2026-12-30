import { parseBirthYear } from "../birthYear";
import { ageBand, type PlayerAge } from "../kidAccount";

export interface AgeInput { year: string; hadBirthday?: boolean }

/** The finished answer, or null while something is still missing. */
export function finishedAge(input: AgeInput): PlayerAge | null {
  const birthYear = parseBirthYear(input.year);
  if (birthYear === null) return null;
  const age: PlayerAge = { birthYear, ...(input.hadBirthday !== undefined ? { hadBirthday: input.hadBirthday } : {}) };
  return ageBand(age) === "ask_birthday" ? null : age;
}

/**
 * The player's own age. Neutral on purpose: it doesn't say why it asks or
 * where the line is. Nothing typed here is saved on the device or tracked.
 */
export function AgeFields({ value, onChange, askBirthday }: { value: AgeInput; onChange: (v: AgeInput) => void; askBirthday: boolean }) {
  const year = parseBirthYear(value.year);
  const invalid = value.year !== "" && year === null;
  const thisYear = askBirthday && year !== null && ageBand({ birthYear: year }) === "ask_birthday";
  return (
    <>
      <label className="birth-year-label dim" htmlFor="birth-year">the year you were born</label>
      <input
        id="birth-year"
        type="text"
        inputMode="numeric"
        autoComplete="off"
        maxLength={4}
        value={value.year}
        onChange={(e) => onChange({ year: e.target.value.replace(/\D/g, "") })}
        className="name-input birth-year-input"
        data-testid="birth-year"
        aria-describedby="birth-year-hint"
        aria-invalid={invalid}
      />
      {/* COPY: pending Liz review */}
      <p
        id="birth-year-hint"
        className={`birth-year-hint${invalid ? " birth-year-hint-error" : ""}`}
        data-testid="birth-year-hint"
        role={invalid ? "alert" : undefined}
      >
        {invalid ? "enter a 4-digit year from 1900 to this year" : "4 digits"}
      </p>
      {thisYear && (
        <fieldset className="birthday-question" data-testid="birthday-question">
          <legend className="dim">have you had your birthday yet this year?</legend>
          {([["yes", true], ["not yet", false]] as const).map(([label, v]) => (
            <label key={label}>
              <input type="radio" name="had-birthday" checked={value.hadBirthday === v} onChange={() => onChange({ ...value, hadBirthday: v })} />
              {label}
            </label>
          ))}
        </fieldset>
      )}
    </>
  );
}
