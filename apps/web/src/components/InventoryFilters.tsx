import { Icon } from "./Icon";

interface InventoryFiltersProps<T extends string> {
  label: string;
  placeholder: string;
  query: string;
  onQuery: (query: string) => void;
  filters: { id: T; label: string; count: number }[];
  active: T;
  onFilter: (filter: T) => void;
  visible: number;
  total: number;
}

export function InventoryFilters<T extends string>({
  label,
  placeholder,
  query,
  onQuery,
  filters,
  active,
  onFilter,
  visible,
  total,
}: InventoryFiltersProps<T>) {
  return (
    <section className="inventory-filters" aria-label={label}>
      <div className="inventory-filters__bar">
        <label className="search-field">
          <Icon name="search" size={17} />
          <span className="sr-only">{placeholder}</span>
          <input
            type="search"
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            placeholder={placeholder}
          />
        </label>
        <div className="inventory-filters__choices">
          {filters.map(({ id, label, count }) => (
            <button key={id} type="button" aria-pressed={active === id} onClick={() => onFilter(id)}>
              {label}
              <span>{count}</span>
            </button>
          ))}
        </div>
      </div>
      <p role="status">
        Показано {visible} из {total}
      </p>
      {visible === 0 && (
        <div className="inventory-filters__empty">
          <strong>Ничего не найдено</strong>
          <button
            className="button button--secondary"
            type="button"
            onClick={() => {
              onQuery("");
              onFilter(filters[0]!.id);
            }}
          >
            Сбросить фильтры
          </button>
        </div>
      )}
    </section>
  );
}
