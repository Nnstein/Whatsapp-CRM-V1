"use client";

import { Fragment, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Package,
  Plus,
  Trash2,
  Edit2,
  Loader2,
  CreditCard,
  CheckCircle2,
  Image as ImageIcon,
  LayoutGrid,
  List,
  Search,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Download,
  UploadCloud,
  X,
  Eye,
  EyeOff,
  Globe,
} from "lucide-react";
import { uploadAccountMedia } from "@/lib/storage/upload-media";
import type { CatalogVariant } from "@/lib/catalog/csv";
import {
  CATALOG_LANGUAGE_OPTIONS,
  DEFAULT_CATALOG_LANGUAGE,
  normalizeLanguageCode,
  resolveLocalizedProduct,
  resolveLocalizedVariantLabel,
  type ProductTranslations,
} from "@/lib/catalog/i18n";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { SettingsPanelHead } from "./settings-panel-head";
import { useAuth } from "@/hooks/use-auth";

export interface CatalogProduct {
  id: string;
  sku?: string | null;
  name: string;
  description: string | null;
  price: number;
  sale_price?: number | null;
  currency: string;
  quantity?: string;
  categories?: string[];
  image_url: string | null;
  images?: string[];
  has_variants?: boolean;
  variants: CatalogVariant[];
  tags: string[];
  is_active: boolean;
  sort_order: number;
  store_connection_id?: string | null;
  external_product_id?: string | null;
  meta_product_id?: string | null;
  meta_retailer_id?: string | null;
  meta_catalog_id?: string | null;
  translations?: ProductTranslations;
  created_at: string;
  updated_at: string;
}

function formatPrice(currency: string, value: number): string {
  const num = Number(value) || 0;
  return `${currency} ${num.toFixed(2)}`;
}

export function CatalogManager() {
  const { canEditSettings, defaultCurrency } = useAuth();

  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [loading, setLoading] = useState(true);
  const [paymentInstructions, setPaymentInstructions] = useState("");
  const [savingInstructions, setSavingInstructions] = useState(false);

  // Dialog state
  const [modalOpen, setModalOpen] = useState(false);
  const [uploadingCsv, setUploadingCsv] = useState(false);
  const [editingProduct, setEditingProduct] = useState<CatalogProduct | null>(null);
  const [savingProduct, setSavingProduct] = useState(false);

  // Bulk action state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkLoading, setBulkLoading] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());

  // View, language, search, sort & pagination state
  const [displayLanguage, setDisplayLanguage] = useState(DEFAULT_CATALOG_LANGUAGE);
  const [savingLanguage, setSavingLanguage] = useState(false);
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "hidden">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortOption, setSortOption] = useState<
    "created-desc" | "name-asc" | "name-desc" | "price-asc" | "price-desc" | "qty-desc"
  >("created-desc");
  const [pageSize, setPageSize] = useState(12);
  const [currentPage, setCurrentPage] = useState(1);

  // Form fields
  const [formSku, setFormSku] = useState("");
  const [formName, setFormName] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formPrice, setFormPrice] = useState("");
  const [formSalePrice, setFormSalePrice] = useState("");
  const [formQuantity, setFormQuantity] = useState("Infinite");
  const [formImages, setFormImages] = useState<string[]>([]);
  const [newImageUrl, setNewImageUrl] = useState("");
  const [uploadingImage, setUploadingImage] = useState(false);
  const [formTags, setFormTags] = useState("");
  const [formCategories, setFormCategories] = useState("");
  const [formOptionName, setFormOptionName] = useState("Color");
  const [formVariantRows, setFormVariantRows] = useState<CatalogVariant[]>([]);
  const [quickVariantsInput, setQuickVariantsInput] = useState("");

  const activeCurrency = defaultCurrency || "SAR";

  const languageOptions = (() => {
    const known = new Map<string, string>();
    for (const opt of CATALOG_LANGUAGE_OPTIONS) {
      known.set(opt.code, opt.label);
    }
    for (const p of products) {
      if (p.translations && typeof p.translations === "object") {
        for (const code of Object.keys(p.translations)) {
          const norm = normalizeLanguageCode(code);
          if (!known.has(norm)) {
            known.set(norm, norm.toUpperCase());
          }
        }
      }
    }
    return Array.from(known.entries()).map(([code, label]) => ({ code, label }));
  })();

  const activeCount = products.filter((p) => p.is_active).length;
  const hiddenCount = products.filter((p) => !p.is_active).length;

  const filteredProducts = products.filter((p) => {
    if (statusFilter === "active" && !p.is_active) return false;
    if (statusFilter === "hidden" && p.is_active) return false;

    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase().trim();
    const resolved = resolveLocalizedProduct(p, displayLanguage);

    const matchesTranslations =
      p.translations && typeof p.translations === "object"
        ? Object.values(p.translations).some(
            (t) =>
              t &&
              ((typeof t.name === "string" && t.name.toLowerCase().includes(q)) ||
                (typeof t.description === "string" &&
                  t.description.toLowerCase().includes(q)) ||
                (Array.isArray(t.categories) &&
                  t.categories.some((c) => c.toLowerCase().includes(q)))),
          )
        : false;

    return (
      resolved.name.toLowerCase().includes(q) ||
      p.name.toLowerCase().includes(q) ||
      (p.sku && p.sku.toLowerCase().includes(q)) ||
      (resolved.description && resolved.description.toLowerCase().includes(q)) ||
      (p.description && p.description.toLowerCase().includes(q)) ||
      (p.tags && p.tags.some((t) => t.toLowerCase().includes(q))) ||
      (resolved.categories.some((c) => c.toLowerCase().includes(q))) ||
      matchesTranslations ||
      (p.variants &&
        p.variants.some(
          (v) =>
            v.label?.toLowerCase().includes(q) ||
            v.sku?.toLowerCase().includes(q) ||
            (v.translations &&
              Object.values(v.translations).some((tv) =>
                tv.toLowerCase().includes(q),
              )),
        ))
    );
  });

  const sortedProducts = [...filteredProducts].sort((a, b) => {
    switch (sortOption) {
      case "name-asc":
        return resolveLocalizedProduct(a, displayLanguage).name.localeCompare(
          resolveLocalizedProduct(b, displayLanguage).name,
        );
      case "name-desc":
        return resolveLocalizedProduct(b, displayLanguage).name.localeCompare(
          resolveLocalizedProduct(a, displayLanguage).name,
        );
      case "price-asc":
        return (a.sale_price ?? a.price) - (b.sale_price ?? b.price);
      case "price-desc":
        return (b.sale_price ?? b.price) - (a.sale_price ?? a.price);
      case "qty-desc": {
        const qA =
          a.quantity === "Infinite" ? 999999 : parseInt(a.quantity || "0", 10) || 0;
        const qB =
          b.quantity === "Infinite" ? 999999 : parseInt(b.quantity || "0", 10) || 0;
        return qB - qA;
      }
      case "created-desc":
      default:
        return (
          new Date(b.created_at || 0).getTime() -
          new Date(a.created_at || 0).getTime()
        );
    }
  });

  const totalPages = Math.max(1, Math.ceil(sortedProducts.length / pageSize));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const startIndex = (safeCurrentPage - 1) * pageSize;
  const paginatedProducts = sortedProducts.slice(startIndex, startIndex + pageSize);

  const pageIds = paginatedProducts.map((p) => p.id);
  const allPageSelected =
    pageIds.length > 0 && pageIds.every((id) => selectedIds.has(id));
  const somePageSelected = pageIds.some((id) => selectedIds.has(id));

  useEffect(() => {
    fetchProducts();
    fetchAccountDetails();
  }, []);

  async function fetchProducts() {
    try {
      const res = await fetch("/api/catalog");
      if (res.ok) {
        const data = await res.json();
        const nextProducts: CatalogProduct[] = data.products || [];
        setProducts(nextProducts);
        const validIds = new Set(nextProducts.map((p) => p.id));
        setSelectedIds((prev) => {
          const pruned = new Set<string>();
          prev.forEach((id) => {
            if (validIds.has(id)) pruned.add(id);
          });
          return pruned;
        });
      }
    } catch (err) {
      console.error("Failed to load catalog:", err);
    } finally {
      setLoading(false);
    }
  }

  async function fetchAccountDetails() {
    try {
      const res = await fetch("/api/account");
      if (res.ok) {
        const data = await res.json();
        setPaymentInstructions(data.account?.payment_instructions || "");
        if (data.account?.default_language) {
          setDisplayLanguage(normalizeLanguageCode(data.account.default_language));
        }
      }
    } catch (err) {
      console.error("Failed to load account details:", err);
    }
  }

  async function handleLanguageChange(nextRawLang: string) {
    const nextLang = normalizeLanguageCode(nextRawLang);
    setDisplayLanguage(nextLang);
    if (!canEditSettings) return;

    setSavingLanguage(true);
    try {
      const res = await fetch("/api/catalog/language", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: nextLang }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to update catalog language");
      }

      const label =
        languageOptions.find((o) => o.code === nextLang)?.label || nextLang.toUpperCase();
      if (data.migration_pending) {
        toast.info(
          `Previewing catalog in ${label}. Run migration 055_multilingual_catalog.sql to save this preference.`,
        );
      } else if (
        Number(data.total_products ?? 0) > 0 &&
        Number(data.has_translations_count ?? 0) === 0
      ) {
        toast.success(
          `Catalog language set to ${label}. Re-sync your connected store once to load translations for existing products.`,
        );
      } else {
        toast.success(`Catalog language set to ${label}`);
      }

      if (Number(data.updated_count ?? 0) > 0) {
        fetchProducts();
      }
    } catch (err: unknown) {
      toast.error(
        err instanceof Error ? err.message : "Failed to update catalog language",
      );
    } finally {
      setSavingLanguage(false);
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectPage() {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allPageSelected) {
        pageIds.forEach((id) => next.delete(id));
      } else {
        pageIds.forEach((id) => next.add(id));
      }
      return next;
    });
  }

  function selectAllMatching() {
    setSelectedIds(new Set(sortedProducts.map((p) => p.id)));
  }

  function clearSelection() {
    setSelectedIds(new Set());
  }

  function toggleExpand(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function openCreateModal() {
    setEditingProduct(null);
    setFormSku("");
    setFormName("");
    setFormDesc("");
    setFormPrice("");
    setFormSalePrice("");
    setFormQuantity("Infinite");
    setFormImages([]);
    setNewImageUrl("");
    setFormTags("");
    setFormCategories("");
    setFormOptionName("Color");
    setFormVariantRows([]);
    setQuickVariantsInput("");
    setModalOpen(true);
  }

  function openEditModal(p: CatalogProduct) {
    const resolved = resolveLocalizedProduct(p, displayLanguage);
    setEditingProduct(p);
    setFormSku(p.sku || "");
    setFormName(resolved.name);
    setFormDesc(resolved.description || "");
    setFormPrice(String(p.price));
    setFormSalePrice(p.sale_price != null ? String(p.sale_price) : "");
    setFormQuantity(p.quantity || "Infinite");
    setFormImages(
      p.images && p.images.length > 0
        ? p.images
        : p.image_url
          ? [p.image_url]
          : [],
    );
    setNewImageUrl("");
    setFormTags((p.tags || []).join(", "));
    setFormCategories(resolved.categories.join(", "));
    const existingVars = Array.isArray(p.variants) ? p.variants : [];
    setFormOptionName(
      existingVars.find((v) => v.option_name)?.option_name || "Color",
    );
    setFormVariantRows(existingVars.map((v) => ({ ...v })));
    setQuickVariantsInput("");
    setModalOpen(true);
  }

  function addVariantRow() {
    const basePrice = parseFloat(formPrice);
    setFormVariantRows((prev) => [
      ...prev,
      {
        label: "",
        sku: "",
        price: Number.isFinite(basePrice) && basePrice >= 0 ? basePrice : undefined,
        sale_price: null,
        quantity: formQuantity || "Infinite",
        image_url: "",
        option_name: formOptionName.trim() || "Color",
      },
    ]);
  }

  function updateVariantRow(index: number, patch: Partial<CatalogVariant>) {
    setFormVariantRows((prev) =>
      prev.map((row, idx) => (idx === index ? { ...row, ...patch } : row)),
    );
  }

  function removeVariantRow(index: number) {
    setFormVariantRows((prev) => prev.filter((_, idx) => idx !== index));
  }

  function handleQuickAddVariants() {
    const labels = quickVariantsInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (labels.length === 0) return;

    const basePrice = parseFloat(formPrice);
    const existingLabels = new Set(
      formVariantRows.map((v) => v.label.trim().toLowerCase()),
    );
    const additions: CatalogVariant[] = [];
    for (const label of labels) {
      if (existingLabels.has(label.toLowerCase())) continue;
      existingLabels.add(label.toLowerCase());
      additions.push({
        label,
        sku: "",
        price: Number.isFinite(basePrice) && basePrice >= 0 ? basePrice : undefined,
        sale_price: null,
        quantity: formQuantity || "Infinite",
        image_url: "",
        option_name: formOptionName.trim() || "Color",
      });
    }
    if (additions.length > 0) {
      setFormVariantRows((prev) => [...prev, ...additions]);
    }
    setQuickVariantsInput("");
  }

  async function handleFileUpload(files: FileList | File[]) {
    if (!files || files.length === 0) return;
    setUploadingImage(true);

    const uploadedUrls: string[] = [];
    for (const file of Array.from(files)) {
      if (!file.type.startsWith("image/")) {
        toast.error(`${file.name} is not an image file`);
        continue;
      }
      try {
        const { publicUrl } = await uploadAccountMedia("chat-media", file);
        uploadedUrls.push(publicUrl);
      } catch {
        const dataUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.readAsDataURL(file);
        });
        uploadedUrls.push(dataUrl);
      }
    }

    if (uploadedUrls.length > 0) {
      setFormImages((prev) => [...prev, ...uploadedUrls]);
      toast.success(`Added ${uploadedUrls.length} image(s)`);
    }
    setUploadingImage(false);
  }

  function handleAddImageUrl() {
    if (!newImageUrl.trim()) return;
    const url = newImageUrl.trim();
    if (
      !url.startsWith("http://") &&
      !url.startsWith("https://") &&
      !url.startsWith("data:")
    ) {
      toast.error("Valid image URL required");
      return;
    }
    setFormImages((prev) => [...prev, url]);
    setNewImageUrl("");
  }

  function handleRemoveImage(index: number) {
    setFormImages((prev) => prev.filter((_, i) => i !== index));
  }

  function handleSetCoverImage(index: number) {
    if (index === 0) return;
    setFormImages((prev) => {
      const copy = [...prev];
      const [target] = copy.splice(index, 1);
      return [target, ...copy];
    });
  }

  async function handleSaveProduct() {
    if (!formName.trim()) {
      toast.error("Product name is required");
      return;
    }
    const priceNum = parseFloat(formPrice);
    if (isNaN(priceNum) || priceNum < 0) {
      toast.error("Valid price is required");
      return;
    }
    const trimmedSale = formSalePrice.trim();
    const salePriceNum = trimmedSale === "" ? null : parseFloat(trimmedSale);
    if (salePriceNum !== null && (isNaN(salePriceNum) || salePriceNum < 0)) {
      toast.error("Sale price must be a non-negative number");
      return;
    }

    setSavingProduct(true);
    const parsedTags = formTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const parsedCategories = formCategories
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean);
    const optName = formOptionName.trim() || undefined;
    const parsedVariants: CatalogVariant[] = [];
    for (const v of formVariantRows) {
      const label = (v.label || "").trim();
      if (!label) continue;
      const vPrice =
        typeof v.price === "number" && Number.isFinite(v.price) && v.price >= 0
          ? v.price
          : priceNum;
      const vSalePrice =
        typeof v.sale_price === "number" &&
        Number.isFinite(v.sale_price) &&
        v.sale_price >= 0
          ? v.sale_price
          : null;
      const vImage = v.image_url?.trim() || null;
      parsedVariants.push({
        label,
        ...(v.sku?.trim() ? { sku: v.sku.trim() } : {}),
        price: vPrice,
        sale_price: vSalePrice,
        quantity: v.quantity?.trim() || "Infinite",
        ...(vImage ? { image_url: vImage } : {}),
        price_modifier: vPrice - priceNum,
        ...(optName || v.option_name
          ? { option_name: optName || v.option_name }
          : {}),
        ...(v.translations
          ? {
              translations: {
                ...v.translations,
                [displayLanguage]: label,
              },
            }
          : {}),
      });
    }

    const mergedTranslations: ProductTranslations = {
      ...(editingProduct?.translations && typeof editingProduct.translations === "object"
        ? editingProduct.translations
        : {}),
      [displayLanguage]: {
        name: formName.trim(),
        description: formDesc.trim() || null,
        categories: parsedCategories,
      },
    };

    const payload = {
      sku: formSku.trim() || null,
      name: formName.trim(),
      description: formDesc.trim() || null,
      price: priceNum,
      sale_price: salePriceNum,
      quantity: formQuantity.trim() || "Infinite",
      currency: activeCurrency,
      image_url: formImages[0] || null,
      images: formImages,
      tags: parsedTags,
      categories: parsedCategories,
      variants: parsedVariants,
      translations: mergedTranslations,
    };

    try {
      const url = editingProduct
        ? `/api/catalog/${editingProduct.id}`
        : "/api/catalog";
      const method = editingProduct ? "PUT" : "POST";
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to save product");
      }

      toast.success(editingProduct ? "Product updated" : "Product created");
      setModalOpen(false);
      fetchProducts();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Failed to save product");
    } finally {
      setSavingProduct(false);
    }
  }

  async function handleImportCsv(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploadingCsv(true);
    const formData = new FormData();
    formData.append("file", file);

    try {
      const res = await fetch("/api/catalog/import", {
        method: "POST",
        body: formData,
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to import catalog file");
      }

      const imported = Number(data.imported_count ?? 0);
      const variants = Number(data.variant_count ?? 0);
      const created = Number(data.created_count ?? 0);
      const updated = Number(data.updated_count ?? 0);

      const parts = [
        `Imported ${imported} product${imported === 1 ? "" : "s"}`,
        variants > 0 ? `(${variants} variant${variants === 1 ? "" : "s"})` : null,
      ].filter(Boolean);
      const detail =
        updated > 0 ? ` — ${created} new, ${updated} updated` : "";
      toast.success(`${parts.join(" ")}${detail}`);
      fetchProducts();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Catalog import failed");
    } finally {
      setUploadingCsv(false);
      e.target.value = "";
    }
  }

  async function handleBulkAction(action: "delete" | "activate" | "hide") {
    const ids = [...selectedIds];
    if (ids.length === 0) return;

    setBulkLoading(true);
    try {
      const res = await fetch("/api/catalog/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ids }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Bulk ${action} failed`);
      }

      const count = Number(data.affected_count ?? ids.length);
      if (action === "delete") {
        toast.success(`Deleted ${count} product${count === 1 ? "" : "s"}`);
        setSelectedIds(new Set());
        setBulkDeleteOpen(false);
      } else if (action === "activate") {
        toast.success(`Activated ${count} product${count === 1 ? "" : "s"}`);
        setSelectedIds(new Set());
      } else {
        toast.success(`Hidden ${count} product${count === 1 ? "" : "s"}`);
        setSelectedIds(new Set());
      }
      fetchProducts();
    } catch (err: unknown) {
      toast.error(
        err instanceof Error ? err.message : `Bulk ${action} failed`,
      );
    } finally {
      setBulkLoading(false);
    }
  }

  async function handleToggleActive(p: CatalogProduct) {
    try {
      const res = await fetch(`/api/catalog/${p.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_active: !p.is_active }),
      });
      if (res.ok) {
        toast.success(p.is_active ? "Product hidden" : "Product activated");
        fetchProducts();
      }
    } catch {
      toast.error("Failed to toggle product status");
    }
  }

  async function handleDeleteProduct(id: string) {
    if (!confirm("Are you sure you want to delete this product?")) return;
    try {
      const res = await fetch(`/api/catalog/${id}`, { method: "DELETE" });
      if (res.ok) {
        toast.success("Product deleted");
        setSelectedIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        fetchProducts();
      }
    } catch {
      toast.error("Failed to delete product");
    }
  }

  async function handleSavePaymentInstructions() {
    setSavingInstructions(true);
    try {
      const res = await fetch("/api/account", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payment_instructions: paymentInstructions }),
      });
      if (res.ok) {
        toast.success("Payment instructions saved");
      } else {
        toast.error("Failed to save payment instructions");
      }
    } catch {
      toast.error("Failed to save payment instructions");
    } finally {
      setSavingInstructions(false);
    }
  }

  const renderImportLabel = (
    <label className="cursor-pointer">
      <span className="inline-flex items-center justify-center gap-1.5 text-xs font-medium h-8 px-3 rounded-md border border-input bg-background hover:bg-accent hover:text-accent-foreground">
        {uploadingCsv && <Loader2 className="size-3.5 animate-spin" />}
        Import XLSX / CSV
      </span>
      <input
        type="file"
        accept=".csv,.xlsx"
        className="hidden"
        onChange={handleImportCsv}
        disabled={uploadingCsv}
      />
    </label>
  );

  return (
    <section className="space-y-6 max-w-5xl animate-in fade-in-50 duration-200">
      <SettingsPanelHead
        title="Product Catalog & Payment Instructions"
        description="Manage the products your bot presents in WhatsApp and the payment instructions sent at checkout."
      />

      {/* Catalog Card */}
      <Card>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 space-y-0 pb-4">
          <div>
            <CardTitle className="flex items-center gap-2 text-foreground">
              <Package className="size-4 text-primary" />
              Products ({products.length})
            </CardTitle>
            <CardDescription className="text-muted-foreground mt-1">
              Upload a Zid export (.xlsx or .csv) directly — parent products and
              variants stay grouped automatically.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div
              className="inline-flex items-center gap-1.5 rounded-md border border-input bg-background px-2 h-8"
              title="Preferred catalog display & sync language"
            >
              {savingLanguage ? (
                <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
              ) : (
                <Globe className="size-3.5 text-muted-foreground" />
              )}
              <select
                aria-label="Catalog display language"
                className="bg-transparent text-xs outline-none cursor-pointer"
                value={displayLanguage}
                disabled={savingLanguage}
                onChange={(e) => handleLanguageChange(e.target.value)}
              >
                {languageOptions.map((opt) => (
                  <option key={opt.code} value={opt.code}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => window.open("/api/catalog/export?template=1", "_blank")}
              className="gap-1.5 text-xs"
            >
              <Download className="size-3.5" />
              Template
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => window.open("/api/catalog/export", "_blank")}
              className="gap-1.5 text-xs"
            >
              Export CSV
            </Button>
            {canEditSettings && (
              <>
                {renderImportLabel}
                <Button onClick={openCreateModal} size="sm" className="gap-1.5">
                  <Plus className="size-4" />
                  Add Product
                </Button>
              </>
            )}
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {/* Toolbar: Select, Search, Filter, Sort, Page Size & View Toggle */}
          {products.length > 0 && (
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 pb-2 border-b">
              <div className="flex items-center gap-2 flex-1 max-w-lg">
                {canEditSettings && paginatedProducts.length > 0 && (
                  <Checkbox
                    checked={allPageSelected}
                    indeterminate={!allPageSelected && somePageSelected}
                    onCheckedChange={toggleSelectPage}
                    aria-label="Select all products on this page"
                    title="Select all on page"
                  />
                )}
                <div className="relative flex-1">
                  <Search className="absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
                  <Input
                    placeholder="Search by name, SKU, variant, or tag..."
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setCurrentPage(1);
                    }}
                    className="pl-8 h-8 text-xs"
                  />
                </div>

                <div className="flex items-center border rounded-md p-0.5 bg-muted/40 text-xs shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("all");
                      setCurrentPage(1);
                    }}
                    className={`px-2 py-1 rounded-sm text-[11px] font-medium transition-colors ${
                      statusFilter === "all"
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    All ({products.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("active");
                      setCurrentPage(1);
                    }}
                    className={`px-2 py-1 rounded-sm text-[11px] font-medium transition-colors ${
                      statusFilter === "active"
                        ? "bg-background text-emerald-600 dark:text-emerald-400 shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Active ({activeCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("hidden");
                      setCurrentPage(1);
                    }}
                    className={`px-2 py-1 rounded-sm text-[11px] font-medium transition-colors ${
                      statusFilter === "hidden"
                        ? "bg-background text-amber-600 dark:text-amber-400 shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Hidden ({hiddenCount})
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <div className="flex items-center gap-1">
                  <ArrowUpDown className="size-3.5 text-muted-foreground" />
                  <select
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs outline-none"
                    value={sortOption}
                    onChange={(e) => {
                      setSortOption(e.target.value as typeof sortOption);
                      setCurrentPage(1);
                    }}
                  >
                    <option value="created-desc">Newest First</option>
                    <option value="name-asc">Name: A to Z</option>
                    <option value="name-desc">Name: Z to A</option>
                    <option value="price-asc">Price: Low to High</option>
                    <option value="price-desc">Price: High to Low</option>
                    <option value="qty-desc">Highest Stock</option>
                  </select>
                </div>

                <select
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs outline-none"
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setCurrentPage(1);
                  }}
                >
                  <option value={8}>8 / page</option>
                  <option value={12}>12 / page</option>
                  <option value={24}>24 / page</option>
                  <option value={50}>50 / page</option>
                </select>

                <div className="flex items-center border rounded-md p-0.5 bg-muted/40">
                  <Button
                    type="button"
                    variant={viewMode === "grid" ? "secondary" : "ghost"}
                    size="sm"
                    className="h-7 w-7 p-0"
                    onClick={() => setViewMode("grid")}
                    title="Tiles View"
                  >
                    <LayoutGrid className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    variant={viewMode === "list" ? "secondary" : "ghost"}
                    size="sm"
                    className="h-7 w-7 p-0"
                    onClick={() => setViewMode("list")}
                    title="List View"
                  >
                    <List className="size-3.5" />
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* Bulk Action Bar */}
          {canEditSettings && selectedIds.size > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-foreground">
                  {selectedIds.size} selected
                </span>
                {selectedIds.size < sortedProducts.length && (
                  <button
                    type="button"
                    onClick={selectAllMatching}
                    className="text-primary hover:underline font-medium"
                  >
                    Select all {sortedProducts.length} matching
                  </button>
                )}
                <button
                  type="button"
                  onClick={clearSelection}
                  className="text-muted-foreground hover:text-foreground"
                >
                  Clear
                </button>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  disabled={bulkLoading}
                  onClick={() => handleBulkAction("activate")}
                >
                  <Eye className="size-3" />
                  Activate
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  disabled={bulkLoading}
                  onClick={() => handleBulkAction("hide")}
                >
                  <EyeOff className="size-3" />
                  Hide
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  disabled={bulkLoading}
                  onClick={() => setBulkDeleteOpen(true)}
                >
                  <Trash2 className="size-3" />
                  Delete ({selectedIds.size})
                </Button>
              </div>
            </div>
          )}

          {loading ? (
            <div className="flex justify-center p-8">
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            </div>
          ) : products.length === 0 ? (
            <div className="text-center py-12 border border-dashed rounded-lg space-y-3">
              <Package className="size-10 text-muted-foreground/50 mx-auto" />
              <p className="text-sm font-medium text-foreground">
                No products added yet
              </p>
              <p className="text-xs text-muted-foreground">
                Add products manually, download the template, or upload a Zid
                .xlsx / .csv file directly.
              </p>
              {canEditSettings && (
                <div className="flex items-center justify-center gap-2 pt-2">
                  {renderImportLabel}
                  <Button
                    onClick={openCreateModal}
                    variant="default"
                    size="sm"
                    className="gap-1.5"
                  >
                    <Plus className="size-4" />
                    Add Product
                  </Button>
                </div>
              )}
            </div>
          ) : sortedProducts.length === 0 ? (
            <div className="text-center py-8 border border-dashed rounded-lg">
              <p className="text-xs text-muted-foreground">
                No products matching &ldquo;{searchQuery}&rdquo;
              </p>
            </div>
          ) : viewMode === "list" ? (
            /* List View Table with Expandable Variant Sub-Table */
            <div className="overflow-x-auto border rounded-lg">
              <table className="w-full text-xs text-left">
                <thead className="bg-muted/50 text-muted-foreground font-medium border-b">
                  <tr>
                    {canEditSettings && (
                      <th className="p-2.5 w-8">
                        <Checkbox
                          checked={allPageSelected}
                          indeterminate={!allPageSelected && somePageSelected}
                          onCheckedChange={toggleSelectPage}
                          aria-label="Select page"
                        />
                      </th>
                    )}
                    <th className="p-2.5">Product</th>
                    <th className="p-2.5">SKU</th>
                    <th className="p-2.5">Stock</th>
                    <th className="p-2.5">Price ({activeCurrency})</th>
                    <th className="p-2.5">Status</th>
                    {canEditSettings && (
                      <th className="p-2.5 text-right">Actions</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {paginatedProducts.map((p) => {
                    const resolved = resolveLocalizedProduct(p, displayLanguage);
                    const variantList = Array.isArray(p.variants) ? p.variants : [];
                    const isExpanded = expandedIds.has(p.id);
                    const isSelected = selectedIds.has(p.id);
                    return (
                      <Fragment key={p.id}>
                        <tr
                          className={`${
                            !p.is_active ? "opacity-60 bg-muted/20" : ""
                          } ${isSelected ? "bg-primary/5" : ""}`}
                        >
                          {canEditSettings && (
                            <td className="p-2.5 align-top">
                              <Checkbox
                                checked={isSelected}
                                onCheckedChange={() => toggleSelect(p.id)}
                                aria-label={`Select ${resolved.name}`}
                              />
                            </td>
                          )}
                          <td className="p-2.5">
                            <div className="flex items-start gap-2">
                              {p.image_url ? (
                                <img
                                  src={p.image_url}
                                  alt={resolved.name}
                                  className="size-9 rounded object-cover border shrink-0"
                                />
                              ) : (
                                <div className="size-9 rounded bg-muted flex items-center justify-center text-muted-foreground shrink-0">
                                  <ImageIcon className="size-4" />
                                </div>
                              )}
                              <div className="min-w-0">
                                <span
                                  dir="auto"
                                  className="font-semibold text-foreground line-clamp-1"
                                >
                                  {resolved.name}
                                </span>
                                {resolved.description && (
                                  <span
                                    dir="auto"
                                    className="text-[10px] text-muted-foreground line-clamp-1 block"
                                  >
                                    {resolved.description}
                                  </span>
                                )}
                                {variantList.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => toggleExpand(p.id)}
                                    className="mt-1 inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary hover:bg-primary/15"
                                  >
                                    {variantList.length} variant
                                    {variantList.length === 1 ? "" : "s"}
                                    {isExpanded ? (
                                      <ChevronUp className="size-3" />
                                    ) : (
                                      <ChevronDown className="size-3" />
                                    )}
                                  </button>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="p-2.5 font-mono text-[11px] text-muted-foreground">
                            {p.sku || "—"}
                          </td>
                          <td className="p-2.5">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                                p.quantity === "0"
                                  ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                                  : "bg-muted text-muted-foreground"
                              }`}
                            >
                              {p.quantity || "Infinite"}
                            </span>
                          </td>
                          <td className="p-2.5 font-medium">
                            {p.sale_price != null && p.sale_price < p.price ? (
                              <div className="flex flex-col">
                                <span className="text-primary">
                                  {formatPrice(activeCurrency, p.sale_price)}
                                </span>
                                <span className="text-[10px] text-muted-foreground line-through">
                                  {formatPrice(activeCurrency, p.price)}
                                </span>
                              </div>
                            ) : (
                              <span className="text-primary">
                                {formatPrice(activeCurrency, p.price)}
                              </span>
                            )}
                          </td>
                          <td className="p-2.5">
                            <span
                              className={`px-2 py-0.5 text-[10px] font-medium rounded-full ${
                                p.is_active
                                  ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                                  : "bg-muted text-muted-foreground"
                              }`}
                            >
                              {p.is_active ? "Active" : "Hidden"}
                            </span>
                          </td>
                          {canEditSettings && (
                            <td className="p-2.5 text-right">
                              <div className="flex items-center justify-end gap-1">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 text-[11px] px-2 text-muted-foreground hover:text-foreground"
                                  onClick={() => handleToggleActive(p)}
                                >
                                  {p.is_active ? "Hide" : "Activate"}
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 text-[11px] px-2"
                                  onClick={() => openEditModal(p)}
                                >
                                  <Edit2 className="size-3 mr-1" /> Edit
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 w-7 p-0 text-destructive hover:bg-destructive/10"
                                  onClick={() => handleDeleteProduct(p.id)}
                                >
                                  <Trash2 className="size-3" />
                                </Button>
                              </div>
                            </td>
                          )}
                        </tr>
                        {isExpanded && variantList.length > 0 && (
                          <tr className="bg-muted/20">
                            <td colSpan={canEditSettings ? 7 : 5} className="p-2.5 pl-12">
                              <div className="rounded-md border bg-background overflow-x-auto">
                                <table className="w-full text-[11px]">
                                  <thead className="bg-muted/40 text-muted-foreground border-b">
                                    <tr>
                                      <th className="p-2 text-left">Variant</th>
                                      <th className="p-2 text-left">SKU</th>
                                      <th className="p-2 text-left">Price</th>
                                      <th className="p-2 text-left">Stock</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y">
                                    {variantList.map((v, idx) => {
                                      const vLabel = resolveLocalizedVariantLabel(
                                        v,
                                        displayLanguage,
                                      );
                                      const vPrice =
                                        v.price != null
                                          ? v.price
                                          : p.price + (v.price_modifier ?? 0);
                                      return (
                                        <tr key={`${p.id}-v-${idx}`}>
                                          <td className="p-2">
                                            <div className="flex items-center gap-2">
                                              {v.image_url ? (
                                                <img
                                                  src={v.image_url}
                                                  alt={vLabel}
                                                  className="size-6 rounded object-cover border"
                                                />
                                              ) : (
                                                <div className="size-6 rounded bg-muted flex items-center justify-center text-muted-foreground">
                                                  <ImageIcon className="size-3" />
                                                </div>
                                              )}
                                              <span
                                                dir="auto"
                                                className="font-medium text-foreground"
                                              >
                                                {vLabel}
                                              </span>
                                            </div>
                                          </td>
                                          <td className="p-2 font-mono text-muted-foreground">
                                            {v.sku || "—"}
                                          </td>
                                          <td className="p-2">
                                            {v.sale_price != null &&
                                            v.sale_price < vPrice ? (
                                              <span>
                                                <span className="font-medium text-primary mr-1">
                                                  {formatPrice(activeCurrency, v.sale_price)}
                                                </span>
                                                <span className="text-muted-foreground line-through">
                                                  {formatPrice(activeCurrency, vPrice)}
                                                </span>
                                              </span>
                                            ) : (
                                              <span>{formatPrice(activeCurrency, vPrice)}</span>
                                            )}
                                          </td>
                                          <td className="p-2">
                                            <span
                                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                                                v.quantity === "0"
                                                  ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                                                  : "bg-muted text-muted-foreground"
                                              }`}
                                            >
                                              {v.quantity || p.quantity || "Infinite"}
                                            </span>
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            /* Tiles / Grid View */
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {paginatedProducts.map((p) => {
                const resolved = resolveLocalizedProduct(p, displayLanguage);
                const variantList = Array.isArray(p.variants) ? p.variants : [];
                const isSelected = selectedIds.has(p.id);
                const visibleVariants = variantList.slice(0, 4);
                const extraVariantsCount = Math.max(
                  0,
                  variantList.length - visibleVariants.length,
                );
                return (
                  <div
                    key={p.id}
                    className={`relative p-4 rounded-lg border flex flex-col justify-between space-y-3 transition-colors ${
                      isSelected
                        ? "border-primary bg-primary/5 ring-1 ring-primary/30"
                        : p.is_active
                          ? "bg-card border-border"
                          : "bg-muted/40 border-dashed opacity-60"
                    }`}
                  >
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2 min-w-0">
                          {canEditSettings && (
                            <Checkbox
                              checked={isSelected}
                              onCheckedChange={() => toggleSelect(p.id)}
                              aria-label={`Select ${resolved.name}`}
                              className="mt-0.5 shrink-0"
                            />
                          )}
                          {p.image_url ? (
                            <img
                              src={p.image_url}
                              alt={resolved.name}
                              className="size-10 rounded object-cover border shrink-0"
                            />
                          ) : (
                            <div className="size-10 rounded bg-muted flex items-center justify-center text-muted-foreground shrink-0">
                              <ImageIcon className="size-5" />
                            </div>
                          )}
                          <div className="min-w-0">
                            <h4
                              dir="auto"
                              className="font-semibold text-sm text-foreground line-clamp-1"
                              title={resolved.name}
                            >
                              {resolved.name}
                            </h4>
                            <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                              {p.sale_price != null && p.sale_price < p.price ? (
                                <>
                                  <span className="text-xs font-medium text-primary">
                                    {formatPrice(activeCurrency, p.sale_price)}
                                  </span>
                                  <span className="text-[10px] text-muted-foreground line-through">
                                    {formatPrice(activeCurrency, p.price)}
                                  </span>
                                </>
                              ) : (
                                <span className="text-xs font-medium text-primary">
                                  {formatPrice(activeCurrency, p.price)}
                                </span>
                              )}
                              {p.sku && (
                                <span className="text-[10px] font-mono bg-muted px-1.5 py-0.5 rounded text-muted-foreground">
                                  SKU: {p.sku}
                                </span>
                              )}
                              <span
                                className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                                  p.quantity === "0"
                                    ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                                    : "bg-muted text-muted-foreground"
                                }`}
                              >
                                Qty: {p.quantity || "Infinite"}
                              </span>
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <span
                            className={`px-2 py-0.5 text-[10px] font-medium rounded-full ${
                              p.is_active
                                ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                                : "bg-muted text-muted-foreground"
                            }`}
                          >
                            {p.is_active ? "Active" : "Hidden"}
                          </span>
                          {(p.store_connection_id || p.external_product_id) && (
                            <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400">
                              Synced
                            </span>
                          )}
                        </div>
                      </div>

                      {resolved.description && (
                        <p
                          dir="auto"
                          className="text-xs text-muted-foreground line-clamp-2"
                        >
                          {resolved.description}
                        </p>
                      )}

                      {variantList.length > 0 && (
                        <div className="space-y-1 pt-1">
                          <span className="inline-flex items-center rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                            {variantList.length} variant
                            {variantList.length === 1 ? "" : "s"}
                          </span>
                          <div className="flex flex-wrap gap-1">
                            {visibleVariants.map((v, i) => (
                              <span
                                key={i}
                                dir="auto"
                                className="text-[10px] bg-muted px-1.5 py-0.5 rounded text-muted-foreground"
                              >
                                {resolveLocalizedVariantLabel(v, displayLanguage)}
                              </span>
                            ))}
                            {extraVariantsCount > 0 && (
                              <span className="text-[10px] bg-muted px-1.5 py-0.5 rounded font-medium text-foreground">
                                +{extraVariantsCount} more
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    {canEditSettings && (
                      <div className="flex items-center justify-end gap-2 pt-2 border-t">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 text-xs text-muted-foreground hover:text-foreground"
                          onClick={() => handleToggleActive(p)}
                        >
                          {p.is_active ? "Hide" : "Activate"}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 text-xs"
                          onClick={() => openEditModal(p)}
                        >
                          <Edit2 className="size-3.5 mr-1" />
                          Edit
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 text-xs text-destructive hover:bg-destructive/10"
                          onClick={() => handleDeleteProduct(p.id)}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Pagination Controls Footer */}
          {sortedProducts.length > 0 && (
            <div className="flex items-center justify-between pt-4 border-t text-xs text-muted-foreground">
              <span>
                Showing {startIndex + 1}–
                {Math.min(startIndex + pageSize, sortedProducts.length)} of{" "}
                {sortedProducts.length} products
              </span>
              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={safeCurrentPage === 1}
                  onClick={() => setCurrentPage((prev) => Math.max(1, prev - 1))}
                  className="h-7 px-2"
                >
                  <ChevronLeft className="size-3.5 mr-1" /> Prev
                </Button>
                <span className="px-2 font-mono">
                  Page {safeCurrentPage} of {totalPages}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={safeCurrentPage >= totalPages}
                  onClick={() =>
                    setCurrentPage((prev) => Math.min(totalPages, prev + 1))
                  }
                  className="h-7 px-2"
                >
                  Next <ChevronRight className="size-3.5 ml-1" />
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Payment Instructions Card */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-foreground">
            <CreditCard className="size-4 text-primary" />
            Payment Instructions Template
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            This text is automatically included when a customer checks out in
            WhatsApp (e.g. STC Pay number, Bank IBAN, or cash instructions).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Textarea
            rows={4}
            value={paymentInstructions}
            onChange={(e) => setPaymentInstructions(e.target.value)}
            placeholder="e.g. Please transfer to STC Pay: 0501234567 — Account Name: Bellapierre. Send receipt screenshot here to confirm!"
            disabled={!canEditSettings}
            className="text-sm"
          />
          {canEditSettings && (
            <Button
              onClick={handleSavePaymentInstructions}
              disabled={savingInstructions}
              className="gap-1.5"
            >
              {savingInstructions ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <CheckCircle2 className="size-4" />
              )}
              Save Payment Instructions
            </Button>
          )}
        </CardContent>
      </Card>

      {/* Bulk Delete Confirmation Dialog */}
      <Dialog open={bulkDeleteOpen} onOpenChange={setBulkDeleteOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete {selectedIds.size} products?</DialogTitle>
            <DialogDescription>
              This will permanently remove the selected products and their
              variants from your catalog. Existing customer cart snapshots are
              preserved.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setBulkDeleteOpen(false)}
              disabled={bulkLoading}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => handleBulkAction("delete")}
              disabled={bulkLoading}
              className="gap-1.5"
            >
              {bulkLoading && <Loader2 className="size-4 animate-spin" />}
              Delete {selectedIds.size} Product{selectedIds.size === 1 ? "" : "s"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create / Edit Dialog with Structured Variant Editor */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent className="sm:max-w-2xl max-h-[90vh] flex flex-col p-0 gap-0 overflow-hidden">
          <DialogHeader className="p-6 pb-4 border-b">
            <DialogTitle>
              {editingProduct ? "Edit Product" : "Add New Product"}
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-4 p-6 overflow-y-auto max-h-[calc(90vh-130px)]">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Product Name *</Label>
                <Input
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder="e.g. Mineral Foundation - SPF 15"
                />
              </div>
              <div className="space-y-1.5">
                <Label>SKU (Optional)</Label>
                <Input
                  value={formSku}
                  onChange={(e) => setFormSku(e.target.value)}
                  placeholder="e.g. MF"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <Label>Price ({activeCurrency}) *</Label>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={formPrice}
                  onChange={(e) => setFormPrice(e.target.value)}
                  placeholder="13.50"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Sale Price ({activeCurrency})</Label>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={formSalePrice}
                  onChange={(e) => setFormSalePrice(e.target.value)}
                  placeholder="Optional"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Quantity</Label>
                <Input
                  value={formQuantity}
                  onChange={(e) => setFormQuantity(e.target.value)}
                  placeholder="Infinite"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>Description</Label>
              <Textarea
                rows={3}
                value={formDesc}
                onChange={(e) => setFormDesc(e.target.value)}
                placeholder="Short description of the product"
              />
            </div>

            {/* Product Images Drag & Drop + Gallery */}
            <div className="space-y-2">
              <Label className="flex items-center justify-between text-xs">
                <span>Product Images ({formImages.length})</span>
                <span className="text-[10px] text-muted-foreground">
                  Click thumbnail to set Cover image
                </span>
              </Label>

              <label className="border-2 border-dashed rounded-lg p-4 flex flex-col items-center justify-center cursor-pointer hover:border-primary hover:bg-primary/5 transition-colors text-center relative">
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={(e) =>
                    e.target.files && handleFileUpload(e.target.files)
                  }
                  disabled={uploadingImage}
                />
                {uploadingImage ? (
                  <div className="flex items-center gap-2 py-2">
                    <Loader2 className="size-5 animate-spin text-primary" />
                    <span className="text-xs font-medium">
                      Uploading images...
                    </span>
                  </div>
                ) : (
                  <div className="space-y-1">
                    <UploadCloud className="size-6 text-muted-foreground mx-auto" />
                    <p className="text-xs font-medium text-foreground">
                      Drag &amp; drop images here, or{" "}
                      <span className="text-primary underline">browse</span>
                    </p>
                    <p className="text-[10px] text-muted-foreground">
                      Supports multiple files (PNG, JPG, WEBP)
                    </p>
                  </div>
                )}
              </label>

              <div className="flex items-center gap-1.5 pt-1">
                <Input
                  value={newImageUrl}
                  onChange={(e) => setNewImageUrl(e.target.value)}
                  placeholder="Or paste image URL (https://...)"
                  className="text-xs h-8"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddImageUrl();
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleAddImageUrl}
                  className="h-8 text-xs"
                >
                  Add URL
                </Button>
              </div>

              {formImages.length > 0 && (
                <div className="grid grid-cols-4 sm:grid-cols-6 gap-2 pt-2">
                  {formImages.map((url, idx) => (
                    <div
                      key={idx}
                      onClick={() => handleSetCoverImage(idx)}
                      className={`relative group rounded-md overflow-hidden border aspect-square cursor-pointer transition-all ${
                        idx === 0
                          ? "ring-2 ring-primary border-transparent"
                          : "hover:border-primary"
                      }`}
                      title={
                        idx === 0 ? "Cover image" : "Click to make Cover image"
                      }
                    >
                      <img
                        src={url}
                        alt={`Product image ${idx + 1}`}
                        className="w-full h-full object-cover"
                      />
                      {idx === 0 && (
                        <span className="absolute top-1 left-1 bg-emerald-600 text-white text-[9px] px-1 py-0.5 rounded font-medium shadow">
                          Cover
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemoveImage(idx);
                        }}
                        className="absolute top-1 right-1 bg-black/70 text-white rounded-full p-0.5 opacity-0 group-hover:opacity-100 transition-opacity hover:bg-destructive"
                        title="Remove image"
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Structured Variants Editor */}
            <div className="space-y-3 rounded-lg border p-3 bg-muted/20">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label className="text-xs font-semibold">
                  Variants ({formVariantRows.length})
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    value={formOptionName}
                    onChange={(e) => setFormOptionName(e.target.value)}
                    placeholder="Option name (e.g. Color)"
                    className="h-7 w-36 text-xs bg-background"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={addVariantRow}
                    className="h-7 gap-1 text-xs"
                  >
                    <Plus className="size-3" />
                    Add Variant
                  </Button>
                </div>
              </div>

              {/* Quick comma-separated add */}
              <div className="flex items-center gap-1.5">
                <Input
                  value={quickVariantsInput}
                  onChange={(e) => setQuickVariantsInput(e.target.value)}
                  placeholder="Quick-add shades/sizes (e.g. Ivory, Latte, Maple)"
                  className="h-8 text-xs bg-background"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleQuickAddVariants();
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={handleQuickAddVariants}
                  className="h-8 text-xs shrink-0"
                >
                  Quick Add
                </Button>
              </div>

              {formVariantRows.length > 0 && (
                <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                  {formVariantRows.map((row, idx) => (
                    <div
                      key={idx}
                      className="grid grid-cols-12 gap-1.5 items-center rounded-md border bg-background p-2"
                    >
                      <div className="col-span-1 flex justify-center">
                        {row.image_url ? (
                          <img
                            src={row.image_url}
                            alt={row.label || "Variant"}
                            className="size-7 rounded object-cover border"
                          />
                        ) : (
                          <div className="size-7 rounded bg-muted flex items-center justify-center text-muted-foreground">
                            <ImageIcon className="size-3.5" />
                          </div>
                        )}
                      </div>
                      <Input
                        value={row.label}
                        onChange={(e) =>
                          updateVariantRow(idx, { label: e.target.value })
                        }
                        placeholder="Label *"
                        className="col-span-3 h-7 text-xs"
                      />
                      <Input
                        value={row.sku || ""}
                        onChange={(e) =>
                          updateVariantRow(idx, { sku: e.target.value })
                        }
                        placeholder="SKU"
                        className="col-span-2 h-7 text-xs font-mono"
                      />
                      <Input
                        type="number"
                        step="0.01"
                        min="0"
                        value={row.price ?? ""}
                        onChange={(e) =>
                          updateVariantRow(idx, {
                            price:
                              e.target.value === ""
                                ? undefined
                                : parseFloat(e.target.value),
                          })
                        }
                        placeholder="Price"
                        className="col-span-2 h-7 text-xs"
                      />
                      <Input
                        type="number"
                        step="0.01"
                        min="0"
                        value={row.sale_price ?? ""}
                        onChange={(e) =>
                          updateVariantRow(idx, {
                            sale_price:
                              e.target.value === ""
                                ? null
                                : parseFloat(e.target.value),
                          })
                        }
                        placeholder="Sale"
                        className="col-span-2 h-7 text-xs"
                      />
                      <Input
                        value={row.quantity || ""}
                        onChange={(e) =>
                          updateVariantRow(idx, { quantity: e.target.value })
                        }
                        placeholder="Qty"
                        className="col-span-1 h-7 text-xs"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => removeVariantRow(idx)}
                        className="col-span-1 h-7 w-7 p-0 text-destructive hover:bg-destructive/10 justify-self-center"
                        title="Remove variant"
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                      <Input
                        value={row.image_url || ""}
                        onChange={(e) =>
                          updateVariantRow(idx, { image_url: e.target.value })
                        }
                        placeholder="Variant image URL (optional)"
                        className="col-span-11 col-start-2 h-6 text-[11px]"
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Tags (comma-separated)</Label>
                <Input
                  value={formTags}
                  onChange={(e) => setFormTags(e.target.value)}
                  placeholder="mineral, foundation, matte"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Categories (comma-separated)</Label>
                <Input
                  value={formCategories}
                  onChange={(e) => setFormCategories(e.target.value)}
                  placeholder="Face, Makeup Essentials"
                />
              </div>
            </div>
          </div>

          <DialogFooter className="p-4 border-t bg-muted/40 flex items-center justify-end gap-2">
            <Button variant="outline" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleSaveProduct} disabled={savingProduct}>
              {savingProduct && (
                <Loader2 className="size-4 animate-spin mr-1.5" />
              )}
              {editingProduct ? "Update Product" : "Create Product"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
