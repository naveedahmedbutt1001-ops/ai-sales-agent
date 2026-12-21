import { NativeSelect, Field } from "@/components/ui/input";
import type { BusinessSummary } from "@/lib/business-context";

export function BusinessPicker({ businesses, selected, label = "Business" }: { businesses: BusinessSummary[]; selected: string | null; label?: string }) {
  return (
    <Field label={label}>
      <NativeSelect name="business_id" required defaultValue={selected ?? ""}>
        <option value="" disabled>Choose a business</option>
        {businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      </NativeSelect>
    </Field>
  );
}
