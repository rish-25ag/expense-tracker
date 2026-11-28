import { ScrollView } from 'react-native';
import { Chip } from './ui';
import type { Account, Category } from '../lib/types';

/** Account chips; several can be selected. An empty selection means all accounts. */
export function AccountFilter({
  accounts,
  selected,
  onChange,
}: {
  accounts: Account[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  if (!accounts.length) return null;
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
      <Chip label="All accounts" selected={selected.length === 0} onPress={() => onChange([])} />
      {accounts.map((a) => (
        <Chip
          key={a.id}
          label={`${a.kind === 'other' ? '👛' : '💳'} ${a.name}`}
          selected={selected.includes(a.id)}
          onPress={() => toggle(a.id)}
        />
      ))}
    </ScrollView>
  );
}

/** Category chips; one at a time. null means all categories. */
export function CategoryFilter({
  categories,
  selected,
  onChange,
}: {
  categories: Category[];
  selected: string | null;
  onChange: (id: string | null) => void;
}) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
      <Chip label="All categories" selected={selected === null} onPress={() => onChange(null)} />
      {categories.map((c) => (
        <Chip
          key={c.id}
          label={`${c.icon} ${c.name}`}
          color={c.color}
          selected={selected === c.id}
          onPress={() => onChange(selected === c.id ? null : c.id)}
        />
      ))}
    </ScrollView>
  );
}
