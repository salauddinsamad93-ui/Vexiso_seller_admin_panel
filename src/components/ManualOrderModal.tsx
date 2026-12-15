import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Lock,
  Minus,
  Package,
  Phone,
  Plus,
  Search,
  ShoppingBag,
  Store,
  Truck,
  User,
  X,
} from 'lucide-react';
import { useBackLayer, useBackNav } from '../lib/backNavigation';
import { getContrastTextColor } from '../lib/colorUtils';
import { formatTaka } from '../lib/i18n';
import {
  createStoreOrder,
  decrementProductStock,
  formatSupabaseError,
  upsertStoreCustomer,
} from '../lib/supabase';
import {
  getPrimaryProductImage,
  getStorefrontSettings,
  Language,
  OrderItem,
  OrderRecord,
  ProductRecord,
  StoreRecord,
} from '../types/vexiso';
import { ResilientProductImage } from './ResilientProductImage';

type OrderSource = 'walk_in' | 'phone' | 'relative';
type ManualPaymentMethod = 'Cash' | 'bKash' | 'Nagad' | 'Due / Unpaid';
type ManualInitialStatus = 'delivered' | 'confirmed';
type DeliveryOptionKey = 'pickup' | 'inside_dhaka' | 'outside_dhaka' | `custom:${string}`;

interface ManualOrderModalProps {
  open: boolean;
  store?: StoreRecord;
  storeId: string;
  lang: Language;
  products: ProductRecord[];
  existingOrders: OrderRecord[];
  onClose: () => void;
  onOrderCreated: (createdOrder: OrderRecord, updatedProducts: ProductRecord[]) => void;
}

function generateUniqueOrderCode(
  prefix: 'POS' | 'ORD',
  existingOrders: OrderRecord[]
): string {
  const usedCodes = new Set(
    existingOrders
      .map((o) => (o.order_number || o.order_code || '').trim().toUpperCase())
      .filter(Boolean)
  );
  for (let attempt = 0; attempt < 40; attempt++) {
    const num = 1000 + Math.floor(Math.random() * 9000);
    const candidate = `${prefix}-${num}`;
    if (!usedCodes.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now().toString().slice(-5)}`;
}

export function ManualOrderModal({
  open,
  store,
  storeId,
  lang,
  products,
  existingOrders,
  onClose,
  onOrderCreated,
}: ManualOrderModalProps) {
  const { stepBack } = useBackNav();
  useBackLayer(open, onClose);

  const storefrontSettings = useMemo(
    () =>
      store
        ? getStorefrontSettings(store)
        : {
            announcement_enabled: true,
            announcement_text: '',
            whatsapp_number: '',
            delivery_inside_dhaka: 60,
            delivery_outside_dhaka: 120,
            custom_delivery_areas: [],
          },
    [store]
  );

  const customAreas = storefrontSettings.custom_delivery_areas || [];
  const brandColor = store?.primary_color || '#F85606';
  const brandText = getContrastTextColor(brandColor);

  const [orderSource, setOrderSource] = useState<OrderSource>('walk_in');
  const [productSearch, setProductSearch] = useState('');
  const [quantities, setQuantities] = useState<Record<string, number>>({});

  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [addressDetail, setAddressDetail] = useState('');

  const [deliveryOption, setDeliveryOption] = useState<DeliveryOptionKey>('pickup');
  const [deliveryFeeInput, setDeliveryFeeInput] = useState<string>('0');
  const [discountInput, setDiscountInput] = useState<string>('0');

  const [paymentMethod, setPaymentMethod] = useState<ManualPaymentMethod>('Cash');
  const [initialStatus, setInitialStatus] = useState<ManualInitialStatus>('delivered');

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Reset form cleanly each time the modal opens
  useEffect(() => {
    if (!open) return;
    setOrderSource('walk_in');
    setProductSearch('');
    setQuantities({});
    setCustomerName('');
    setCustomerPhone('');
    setAddressDetail('');
    setDeliveryOption('pickup');
    setDeliveryFeeInput('0');
    setDiscountInput('0');
    setPaymentMethod('Cash');
    setInitialStatus('delivered');
    setSubmitting(false);
    setErrorMsg(null);
  }, [open]);

  const handleSelectSource = (nextSource: OrderSource) => {
    setOrderSource(nextSource);
    setErrorMsg(null);
    if (nextSource === 'walk_in') {
      setDeliveryOption('pickup');
      setDeliveryFeeInput('0');
      setInitialStatus('delivered');
      setPaymentMethod('Cash');
    } else if (nextSource === 'phone') {
      setDeliveryOption('inside_dhaka');
      setDeliveryFeeInput(String(storefrontSettings.delivery_inside_dhaka ?? 60));
      setInitialStatus('confirmed');
    } else {
      // Relative / Special
      setDeliveryOption('pickup');
      setDeliveryFeeInput('0');
      setInitialStatus('delivered');
    }
  };

  const handleSelectDeliveryOption = (nextOpt: DeliveryOptionKey) => {
    setDeliveryOption(nextOpt);
    setErrorMsg(null);
    if (nextOpt === 'pickup') {
      setDeliveryFeeInput('0');
    } else if (nextOpt === 'inside_dhaka') {
      setDeliveryFeeInput(String(storefrontSettings.delivery_inside_dhaka ?? 60));
    } else if (nextOpt === 'outside_dhaka') {
      setDeliveryFeeInput(String(storefrontSettings.delivery_outside_dhaka ?? 120));
    } else if (nextOpt.startsWith('custom:')) {
      const areaName = nextOpt.slice('custom:'.length);
      const found = customAreas.find((a) => a.area === areaName);
      setDeliveryFeeInput(String(found?.charge ?? 0));
    }
  };

  const handleAdjustQty = (product: ProductRecord, delta: number) => {
    const maxStock = Math.max(0, Math.floor(Number(product.stock ?? 0)));
    setQuantities((prev) => {
      const current = prev[product.id] || 0;
      const next = Math.max(0, Math.min(maxStock, current + delta));
      if (next === 0) {
        if (!(product.id in prev)) return prev;
        const copy = { ...prev };
        delete copy[product.id];
        return copy;
      }
      return { ...prev, [product.id]: next };
    });
    setErrorMsg(null);
  };

  const filteredProducts = useMemo(() => {
    const q = productSearch.trim().toLowerCase();
    const list = products.filter((p) => {
      if (!q) return true;
      return (
        p.title.toLowerCase().includes(q) ||
        (p.category || '').toLowerCase().includes(q) ||
        (p.sku || '').toLowerCase().includes(q)
      );
    });
    // Sort selected items & in-stock items first for faster POS selection
    return [...list].sort((a, b) => {
      const aSel = (quantities[a.id] || 0) > 0 ? 1 : 0;
      const bSel = (quantities[b.id] || 0) > 0 ? 1 : 0;
      if (aSel !== bSel) return bSel - aSel;
      const aStock = Number(a.stock ?? 0) > 0 ? 1 : 0;
      const bStock = Number(b.stock ?? 0) > 0 ? 1 : 0;
      return bStock - aStock;
    });
  }, [products, productSearch, quantities]);

  const selectedEntries = useMemo(() => {
    const map = new Map(products.map((p) => [p.id, p]));
    return Object.entries(quantities)
      .filter(([, qty]) => qty > 0)
      .map(([id, qty]) => ({ product: map.get(id), qty }))
      .filter((entry): entry is { product: ProductRecord; qty: number } => Boolean(entry.product));
  }, [products, quantities]);

  const totalUnits = useMemo(
    () => selectedEntries.reduce((sum, e) => sum + e.qty, 0),
    [selectedEntries]
  );

  const subtotal = useMemo(
    () =>
      selectedEntries.reduce(
        (sum, e) => sum + Number(e.product.selling_price ?? e.product.price ?? 0) * e.qty,
        0
      ),
    [selectedEntries]
  );

  const totalBuyingCost = useMemo(
    () =>
      selectedEntries.reduce((sum, e) => {
        const unitCost = Number(
          e.product.cost_price ??
            e.product.buying_price ??
            e.product.purchase_price ??
            e.product.cost ??
            0
        );
        return sum + (Number.isFinite(unitCost) ? unitCost : 0) * e.qty;
      }, 0),
    [selectedEntries]
  );

  const parsedDeliveryFee = Math.max(0, Math.round(Number(deliveryFeeInput) || 0));
  const parsedDiscount = Math.max(0, Math.round(Number(discountInput) || 0));
  const effectiveDiscount = Math.min(subtotal, parsedDiscount);
  const grandTotal = Math.max(0, subtotal - effectiveDiscount + parsedDeliveryFee);
  const estimatedNetProfit = subtotal - effectiveDiscount - totalBuyingCost;
  const isProfitPositive = estimatedNetProfit >= 0;
  const isDeliveryRequired = deliveryOption !== 'pickup';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);

    if (selectedEntries.length === 0) {
      setErrorMsg(
        lang === 'bn'
          ? 'অর্ডার তৈরি করতে অন্তত ১টি পণ্য সিলেক্ট করুন।'
          : 'Please select at least 1 product from your inventory.'
      );
      return;
    }

    const cleanPhone = customerPhone.trim();
    if (isDeliveryRequired && !cleanPhone) {
      setErrorMsg(
        lang === 'bn'
          ? 'ডেলিভারি অর্ডারের জন্য ক্রেতার ফোন নম্বর দেওয়া আবশ্যক।'
          : 'Phone number is required when a delivery option is selected.'
      );
      return;
    }

    // Verify none exceed current stock
    for (const entry of selectedEntries) {
      const avail = Math.max(0, Math.floor(Number(entry.product.stock ?? 0)));
      if (entry.qty > avail) {
        setErrorMsg(
          lang === 'bn'
            ? `"${entry.product.title}" এর পর্যাপ্ত স্টক নেই (উপলব্ধ: ${avail})।`
            : `"${entry.product.title}" only has ${avail} unit(s) in stock.`
        );
        return;
      }
    }

    const resolvedName =
      customerName.trim() ||
      (orderSource === 'walk_in' || deliveryOption === 'pickup'
        ? 'Walk-in Customer'
        : orderSource === 'relative'
          ? lang === 'bn'
            ? 'পরিচিত ক্রেতা'
            : 'Special Customer'
          : 'Phone Customer');

    const resolvedDivision = deliveryOption === 'inside_dhaka' ? 'Dhaka' : '';
    const resolvedDistrict =
      deliveryOption === 'inside_dhaka'
        ? 'Dhaka'
        : deliveryOption.startsWith('custom:')
          ? deliveryOption.slice('custom:'.length)
          : '';
    const sourceLabel =
      orderSource === 'walk_in'
        ? 'Walk-in Shop'
        : orderSource === 'phone'
          ? 'Phone / Inbox'
          : 'Relative / Special';
    const resolvedAddress =
      addressDetail.trim() ||
      (deliveryOption === 'pickup'
        ? lang === 'bn'
          ? `দোকান থেকে সংগ্রহ (${sourceLabel})`
          : `In-Shop Pickup (${sourceLabel})`
        : resolvedDistrict || sourceLabel);

    const orderItems: OrderItem[] = selectedEntries.map(({ product, qty }) => ({
      product_id: product.id,
      title: product.title,
      thumbnail_url: getPrimaryProductImage(product) || null,
      quantity: qty,
      price: Number(product.selling_price ?? product.price ?? 0),
      variant: null,
    }));

    const codePrefix: 'POS' | 'ORD' =
      orderSource === 'walk_in' || deliveryOption === 'pickup' ? 'POS' : 'ORD';
    const generatedCode = generateUniqueOrderCode(codePrefix, existingOrders);

    setSubmitting(true);
    try {
      const createdOrder = await createStoreOrder(storeId, {
        order_code: generatedCode,
        order_number: generatedCode,
        customer_name: resolvedName,
        customer_phone: cleanPhone,
        division: resolvedDivision,
        district: resolvedDistrict,
        upazila: '',
        address_detail: resolvedAddress,
        items: orderItems,
        subtotal,
        delivery_charge: parsedDeliveryFee,
        discount_amount: effectiveDiscount,
        grand_total: grandTotal,
        total_amount: grandTotal,
        payment_method: paymentMethod,
        status: initialStatus,
      });

      // Decrement stock in Supabase for each ordered product
      const updatedMap = new Map<string, ProductRecord>();
      await Promise.all(
        selectedEntries.map(async ({ product, qty }) => {
          const updated = await decrementProductStock(storeId, product.id, qty, product);
          if (updated) {
            updatedMap.set(updated.id, updated);
          }
        })
      );

      const nextProducts = products.map((p) => updatedMap.get(p.id) ?? p);

      // Upsert store_customers in background if a phone number was entered
      if (cleanPhone) {
        void upsertStoreCustomer(storeId, {
          full_name: resolvedName,
          phone: cleanPhone,
          district: resolvedDistrict || null,
          address: addressDetail.trim() || null,
        });
      }

      onOrderCreated(createdOrder, nextProducts);
    } catch (err) {
      setErrorMsg(formatSupabaseError(err, lang));
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-label={lang === 'bn' ? 'নতুন অফলাইন / দোকান অর্ডার' : 'Create Manual Order'}
      onClick={onClose}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-2xl bg-white rounded-t-2xl sm:rounded-2xl border border-slate-200 shadow-2xl overflow-hidden max-h-[92vh] flex flex-col"
      >
        {/* Sticky Modal Header */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => {
                if (!stepBack()) onClose();
              }}
              aria-label={lang === 'bn' ? 'পিছনে যান' : 'Back'}
              className="w-9 h-9 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center shrink-0 cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div className="min-w-0">
              <h2 className="font-display text-base sm:text-lg font-bold text-slate-900 truncate">
                {lang === 'bn' ? 'নতুন অফলাইন / দোকান অর্ডার' : 'Create Manual Order'}
              </h2>
              <p className="text-xs text-slate-500 truncate">
                {lang === 'bn'
                  ? 'দোকানে বিক্রি, ফোন বা আত্মীয়/পরিচিত অর্ডার এন্ট্রি করুন'
                  : 'Log walk-in shop, phone, or special relative sales'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={lang === 'bn' ? 'বন্ধ করুন' : 'Close'}
            className="w-9 h-9 rounded-lg hover:bg-slate-200/70 text-slate-500 flex items-center justify-center shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Modal Body */}
        <div className="p-4 sm:p-5 space-y-5 overflow-y-auto flex-1">
          {errorMsg && (
            <div className="p-3 rounded-xl border border-rose-200 bg-rose-50 text-rose-800 text-xs sm:text-sm flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* 1. Order Type / Source Segmented Control */}
          <div className="space-y-1.5">
            <label className="block text-xs font-bold text-slate-700">
              {lang === 'bn' ? 'অর্ডারের ধরন (Source)' : 'Order Type / Source'}
            </label>
            <div className="grid grid-cols-3 gap-1.5 p-1 bg-slate-100 border border-slate-200/80 rounded-xl">
              {(
                [
                  {
                    id: 'walk_in',
                    icon: Store,
                    en: 'Walk-in Shop',
                    bn: 'দোকানে বিক্রি',
                  },
                  {
                    id: 'phone',
                    icon: Phone,
                    en: 'Phone / Inbox',
                    bn: 'ফোন অর্ডার',
                  },
                  {
                    id: 'relative',
                    icon: User,
                    en: 'Relative / Special',
                    bn: 'আত্মীয় / পরিচিত',
                  },
                ] as const
              ).map((opt) => {
                const active = orderSource === opt.id;
                const Icon = opt.icon;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => handleSelectSource(opt.id)}
                    className={`inline-flex items-center justify-center gap-1.5 min-h-[38px] px-2 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                      active
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{lang === 'bn' ? opt.bn : opt.en}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 2. Select Products from Store Inventory */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                <ShoppingBag className="w-3.5 h-3.5 text-slate-500" />
                <span>
                  {lang === 'bn' ? 'স্টোর ইনভেন্টরি থেকে পণ্য বাছাই করুন' : 'Select Products'}
                </span>
              </label>
              {totalUnits > 0 && (
                <span className="text-xs font-mono font-semibold text-teal-700 tabular-nums">
                  {lang === 'bn'
                    ? `${selectedEntries.length}টি পণ্য · ${totalUnits} পিস`
                    : `${selectedEntries.length} item(s) · ${totalUnits} unit(s)`}
                </span>
              )}
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={productSearch}
                onChange={(e) => setProductSearch(e.target.value)}
                placeholder={
                  lang === 'bn'
                    ? 'পণ্যের নাম বা ক্যাটাগরি দিয়ে খুঁজুন...'
                    : 'Search store products by name or SKU...'
                }
                className="w-full min-h-[40px] pl-9 pr-3.5 py-1.5 text-xs sm:text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-600/15 focus:border-teal-600"
              />
            </div>

            {products.length === 0 ? (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-6 text-center space-y-1.5">
                <Package className="w-6 h-6 text-slate-400 mx-auto" />
                <p className="text-sm font-semibold text-slate-800">
                  {lang === 'bn' ? 'স্টোরে এখনো কোনো পণ্য নেই' : 'No products in your store yet'}
                </p>
                <p className="text-xs text-slate-500">
                  {lang === 'bn'
                    ? 'প্রথমে পণ্য সেকশন থেকে অন্তত একটি পণ্য যোগ করুন।'
                    : 'Add products in the Products tab first to create manual orders.'}
                </p>
              </div>
            ) : filteredProducts.length === 0 ? (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 text-center text-xs text-slate-500">
                {lang === 'bn'
                  ? 'খুঁজে পাওয়া যায়নি — অন্য নাম দিয়ে চেষ্টা করুন।'
                  : 'No products match your search.'}
              </div>
            ) : (
              <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100 max-h-60 overflow-y-auto">
                {filteredProducts.map((product) => {
                  const stock = Math.max(0, Math.floor(Number(product.stock ?? 0)));
                  const qty = quantities[product.id] || 0;
                  const sellingPrice = Number(product.selling_price ?? product.price ?? 0);
                  const thumb = getPrimaryProductImage(product);
                  const outOfStock = stock <= 0;
                  const atMax = qty >= stock;

                  return (
                    <div
                      key={product.id}
                      className={`px-3 py-2.5 flex items-center justify-between gap-2.5 transition-colors ${
                        qty > 0 ? 'bg-teal-50/40' : 'bg-white hover:bg-slate-50/70'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        <div className="w-11 h-11 rounded-lg bg-slate-100 border border-slate-200 overflow-hidden shrink-0 flex items-center justify-center">
                          <ResilientProductImage
                            src={thumb}
                            alt={product.title}
                            iconClassName="w-4 h-4 text-slate-400"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-xs sm:text-sm font-semibold text-slate-900 truncate">
                            {product.title}
                          </p>
                          <p className="text-xs text-slate-500 flex items-center gap-1.5 flex-wrap font-mono tabular-nums mt-0.5">
                            <span className="font-bold text-slate-800">
                              {formatTaka(sellingPrice, lang)}
                            </span>
                            <span aria-hidden="true" className="text-slate-300">
                              ·
                            </span>
                            <span
                              className={
                                outOfStock
                                  ? 'text-rose-600 font-semibold font-sans'
                                  : stock <= 5
                                    ? 'text-amber-700 font-semibold'
                                    : 'text-slate-500'
                              }
                            >
                              {outOfStock
                                ? lang === 'bn'
                                  ? 'স্টক শেষ'
                                  : 'Out of stock'
                                : lang === 'bn'
                                  ? `স্টক: ${stock}`
                                  : `Stock: ${stock}`}
                            </span>
                          </p>
                        </div>
                      </div>

                      {/* +/- Quantity Controls */}
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={qty <= 0}
                          onClick={() => handleAdjustQty(product, -1)}
                          aria-label={lang === 'bn' ? 'পরিমাণ কমান' : 'Decrease quantity'}
                          className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 disabled:opacity-35 flex items-center justify-center cursor-pointer disabled:cursor-not-allowed"
                        >
                          <Minus className="w-3.5 h-3.5" />
                        </button>
                        <span className="w-7 text-center font-mono text-xs sm:text-sm font-bold text-slate-900 tabular-nums">
                          {qty}
                        </span>
                        <button
                          type="button"
                          disabled={outOfStock || atMax}
                          onClick={() => handleAdjustQty(product, 1)}
                          aria-label={lang === 'bn' ? 'পরিমাণ বাড়ান' : 'Increase quantity'}
                          className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-900 disabled:opacity-35 flex items-center justify-center cursor-pointer disabled:cursor-not-allowed"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 3. Customer Details */}
          <div className="space-y-3 pt-1 border-t border-slate-100">
            <p className="text-xs font-bold text-slate-700">
              {lang === 'bn' ? 'ক্রেতার তথ্য' : 'Customer Details'}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="manual-cust-name" className="block text-xs font-medium text-slate-600">
                  {lang === 'bn' ? 'ক্রেতার নাম' : 'Customer Name'}{' '}
                  <span className="text-slate-400">
                    {orderSource === 'walk_in' || deliveryOption === 'pickup'
                      ? lang === 'bn'
                        ? '(খালি রাখলে Walk-in Customer)'
                        : '(defaults to Walk-in Customer)'
                      : lang === 'bn'
                        ? '(ঐচ্ছিক)'
                        : '(Optional)'}
                  </span>
                </label>
                <input
                  id="manual-cust-name"
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="Walk-in Customer"
                  className="w-full min-h-[42px] px-3.5 py-2 text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:border-teal-600"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="manual-cust-phone" className="block text-xs font-medium text-slate-600">
                  {lang === 'bn' ? 'ফোন নম্বর' : 'Phone Number'}{' '}
                  <span className={isDeliveryRequired ? 'text-rose-600 font-semibold' : 'text-slate-400'}>
                    {isDeliveryRequired
                      ? lang === 'bn'
                        ? '(আবশ্যক)'
                        : '(Required)'
                      : lang === 'bn'
                        ? '(ঐচ্ছিক)'
                        : '(Optional)'}
                  </span>
                </label>
                <input
                  id="manual-cust-phone"
                  type="tel"
                  value={customerPhone}
                  onChange={(e) => {
                    setCustomerPhone(e.target.value);
                    if (errorMsg) setErrorMsg(null);
                  }}
                  placeholder="01XXXXXXXXX"
                  className="w-full min-h-[42px] px-3.5 py-2 text-sm font-mono bg-white border border-slate-200 rounded-xl focus:outline-none focus:border-teal-600"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="manual-cust-address" className="block text-xs font-medium text-slate-600">
                {lang === 'bn' ? 'ডেলিভারি ঠিকানা' : 'Delivery Address'}{' '}
                <span className="text-slate-400">
                  {lang === 'bn' ? '(দোকানে পিকআপের জন্য ঐচ্ছিক)' : '(Optional for walk-in pickup)'}
                </span>
              </label>
              <input
                id="manual-cust-address"
                type="text"
                value={addressDetail}
                onChange={(e) => setAddressDetail(e.target.value)}
                placeholder={
                  deliveryOption === 'pickup'
                    ? lang === 'bn'
                      ? 'দোকান থেকে সরাসরি সংগ্রহ (ঐচ্ছিক)'
                      : 'In-Shop Pickup (optional)'
                    : lang === 'bn'
                      ? 'বাসা, রোড, এলাকা, থানা, জেলা...'
                      : 'House, Road, Area, Thana, District...'
                }
                className="w-full min-h-[42px] px-3.5 py-2 text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:border-teal-600"
              />
            </div>
          </div>

          {/* 4. Delivery Option & Custom Discount */}
          <div className="space-y-3 pt-1 border-t border-slate-100">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                <Truck className="w-3.5 h-3.5 text-slate-500" />
                <span>{lang === 'bn' ? 'ডেলিভারি অপশন' : 'Delivery Option'}</span>
              </label>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => handleSelectDeliveryOption('pickup')}
                  className={`min-h-[36px] px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                    deliveryOption === 'pickup'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {lang === 'bn' ? 'দোকান থেকে সংগ্রহ (৳০)' : 'In-Shop Pickup (৳0)'}
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectDeliveryOption('inside_dhaka')}
                  className={`min-h-[36px] px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                    deliveryOption === 'inside_dhaka'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {lang === 'bn' ? 'ঢাকার ভিতরে' : 'Inside Dhaka'} (
                  {formatTaka(storefrontSettings.delivery_inside_dhaka ?? 60, lang)})
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectDeliveryOption('outside_dhaka')}
                  className={`min-h-[36px] px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                    deliveryOption === 'outside_dhaka'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {lang === 'bn' ? 'ঢাকার বাইরে' : 'Outside Dhaka'} (
                  {formatTaka(storefrontSettings.delivery_outside_dhaka ?? 120, lang)})
                </button>

                {customAreas.map((ca) => {
                  const key: DeliveryOptionKey = `custom:${ca.area}`;
                  const active = deliveryOption === key;
                  return (
                    <button
                      key={ca.area}
                      type="button"
                      onClick={() => handleSelectDeliveryOption(key)}
                      className={`min-h-[36px] px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                        active
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {ca.area} ({formatTaka(ca.charge, lang)})
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="manual-delivery-fee" className="block text-xs font-medium text-slate-600">
                  {lang === 'bn' ? 'কাস্টম ডেলিভারি চার্জ (৳)' : 'Delivery Fee (৳)'}
                </label>
                <input
                  id="manual-delivery-fee"
                  type="number"
                  min={0}
                  step={1}
                  value={deliveryFeeInput}
                  onChange={(e) => setDeliveryFeeInput(e.target.value)}
                  className="w-full min-h-[42px] px-3.5 py-2 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-xl focus:outline-none focus:border-teal-600"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="manual-discount" className="block text-xs font-medium text-slate-600">
                  {lang === 'bn' ? 'ছাড় / ডিসকাউন্ট (ছাড় ৳)' : 'Flat Discount (৳)'}
                </label>
                <input
                  id="manual-discount"
                  type="number"
                  min={0}
                  step={1}
                  value={discountInput}
                  onChange={(e) => setDiscountInput(e.target.value)}
                  placeholder="0"
                  className="w-full min-h-[42px] px-3.5 py-2 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-xl focus:outline-none focus:border-teal-600"
                />
              </div>
            </div>
          </div>

          {/* 5. Payment Method & Initial Status */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1 border-t border-slate-100">
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-700">
                {lang === 'bn' ? 'পেমেন্ট মাধ্যম' : 'Payment Method'}
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    { value: 'Cash', en: 'Cash', bn: 'নগদ (Cash)' },
                    { value: 'bKash', en: 'bKash', bn: 'বিকাশ' },
                    { value: 'Nagad', en: 'Nagad', bn: 'নগদ (Nagad)' },
                    { value: 'Due / Unpaid', en: 'Due / Unpaid', bn: 'বাকি' },
                  ] as const
                ).map((pm) => {
                  const active = paymentMethod === pm.value;
                  return (
                    <button
                      key={pm.value}
                      type="button"
                      onClick={() => setPaymentMethod(pm.value)}
                      className={`min-h-[38px] px-2.5 py-1.5 rounded-xl border text-xs font-semibold flex items-center justify-between gap-1.5 transition-all cursor-pointer ${
                        active
                          ? 'border-teal-600 bg-teal-50 text-teal-900'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <span className="truncate">{lang === 'bn' ? pm.bn : pm.en}</span>
                      {active && <Check className="w-3.5 h-3.5 text-teal-700 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-700">
                {lang === 'bn' ? 'অর্ডারের প্রাথমিক স্ট্যাটাস' : 'Initial Order Status'}
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setInitialStatus('delivered')}
                  className={`min-h-[38px] px-3 py-2 rounded-xl border text-left transition-all cursor-pointer ${
                    initialStatus === 'delivered'
                      ? 'border-emerald-600 bg-emerald-50 text-emerald-900'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <span className="block text-xs font-bold">
                    {lang === 'bn' ? 'ডেলিভারি সম্পন্ন' : 'Delivered'}
                  </span>
                  <span className="block text-[10px] opacity-75 mt-0.5">
                    {lang === 'bn' ? 'বিক্রি ও লাভে যুক্ত হবে' : 'Counts in sales & profit'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setInitialStatus('confirmed')}
                  className={`min-h-[38px] px-3 py-2 rounded-xl border text-left transition-all cursor-pointer ${
                    initialStatus === 'confirmed'
                      ? 'border-sky-600 bg-sky-50 text-sky-900'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <span className="block text-xs font-bold">
                    {lang === 'bn' ? 'কনফার্মড' : 'Confirmed'}
                  </span>
                  <span className="block text-[10px] opacity-75 mt-0.5">
                    {lang === 'bn' ? 'প্যাকিং / কুরিয়ারের জন্য' : 'Ready to pack / ship'}
                  </span>
                </button>
              </div>
            </div>
          </div>

          {/* 6. Live Summary & Net Profit Preview */}
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 sm:p-4 space-y-2.5">
            <div className="space-y-1.5 text-xs">
              <div className="flex items-center justify-between text-slate-600">
                <span>{lang === 'bn' ? 'সাবটোটাল' : 'Subtotal'}</span>
                <span className="font-mono font-semibold text-slate-900 tabular-nums">
                  {formatTaka(subtotal, lang)}
                </span>
              </div>
              <div className="flex items-center justify-between text-slate-600">
                <span>{lang === 'bn' ? 'ছাড় / ডিসকাউন্ট' : 'Discount'}</span>
                <span className="font-mono font-semibold text-emerald-700 tabular-nums">
                  -{formatTaka(effectiveDiscount, lang)}
                </span>
              </div>
              <div className="flex items-center justify-between text-slate-600">
                <span>{lang === 'bn' ? 'ডেলিভারি চার্জ' : 'Delivery Charge'}</span>
                <span className="font-mono font-semibold text-slate-900 tabular-nums">
                  +{formatTaka(parsedDeliveryFee, lang)}
                </span>
              </div>
              <div className="flex items-center justify-between pt-2 border-t border-slate-200 text-sm font-bold text-slate-900">
                <span>{lang === 'bn' ? 'সর্বমোট (Grand Total)' : 'Grand Total'}</span>
                <span className="font-mono text-base tabular-nums">
                  {formatTaka(grandTotal, lang)}
                </span>
              </div>
            </div>

            {/* Seller-only Estimated Net Profit */}
            <div
              className={`rounded-lg border px-3 py-2 flex items-center justify-between gap-2 text-xs ${
                isProfitPositive
                  ? 'border-emerald-200 bg-emerald-50/80 text-emerald-800'
                  : 'border-rose-200 bg-rose-50/80 text-rose-800'
              }`}
            >
              <span className="inline-flex items-center gap-1.5 font-semibold">
                <Lock className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {lang === 'bn' ? 'আনুমানিক নিট লাভ (শুধু আপনার)' : 'Estimated Net Profit (Private)'}
                </span>
              </span>
              <span className="font-mono text-sm font-bold tabular-nums">
                {estimatedNetProfit < 0 ? '-' : ''}
                {formatTaka(Math.abs(estimatedNetProfit), lang)}
              </span>
            </div>
          </div>
        </div>

        {/* Sticky Modal Footer */}
        <div className="px-4 sm:px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <p className="text-[11px] text-slate-500">
              {lang === 'bn' ? 'মোট বিল' : 'Total Payable'}
            </p>
            <p className="font-mono text-base font-bold text-slate-900 tabular-nums">
              {formatTaka(grandTotal, lang)}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[42px] px-4 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-xl hover:bg-slate-100 cursor-pointer"
            >
              {lang === 'bn' ? 'বাতিল' : 'Cancel'}
            </button>
            <button
              type="submit"
              disabled={submitting || selectedEntries.length === 0}
              style={{ backgroundColor: brandColor, color: brandText }}
              className="inline-flex items-center gap-1.5 min-h-[42px] px-4 text-xs font-bold rounded-xl shadow-xs hover:opacity-95 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>
                {submitting
                  ? lang === 'bn'
                    ? 'সেভ হচ্ছে...'
                    : 'Saving Order...'
                  : lang === 'bn'
                    ? 'অর্ডার কনফার্ম করুন'
                    : 'Save Manual Order'}
              </span>
            </button>
          </div>
        </div>
      </form>
    </div>,
    document.body
  );
}
