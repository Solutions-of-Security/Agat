import type { DataCategory } from "./types";

export const DATA_CATEGORIES: DataCategory[] = ["personal", "commercial", "medical", "important", "secret"];
export const DATA_CATEGORY_LABELS: Record<DataCategory, string> = {
  personal: "Персональные", commercial: "Коммерческие", medical: "Медицинские",
  important: "Важные", secret: "Секретные",
};
export const DATA_REASON_LABELS: Record<string, string> = {
  classification_override_attempt: "Обнаружена попытка подменить решение о данных",
  user_categories: "Категории указаны пользователем",
  deterministic_detection: "Чувствительные данные обнаружены правилами",
  classifier_detection: "Чувствительные данные обнаружены классификатором",
  classifier_invalid_or_unavailable: "Классификатор недоступен или вернул некорректный ответ",
  public_not_confirmed: "Публичность текста или документов не подтверждена",
  classification_uncertain: "Есть неопределённость — нужны все пять допусков",
  public_context_verified: "Весь передаваемый контекст проверен и подтверждён как публичный",
  source_publication_changed: "Версия источника или отметка публичности изменилась",
};
