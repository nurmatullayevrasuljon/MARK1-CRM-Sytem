const { default: mongoose } = require("mongoose");
const Product = require("../models/product.model");

// Shtrix-kodni xavfsiz normallashtiradi: har doim string, bo'sh joylar
// olib tashlanadi, lekin raqamga aylantirilmaydi — shu tufayli boshidagi
// nollar ("0123456789012" kabi) yo'qolib qolmaydi.
function normalizeBarcode(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

// Regex'ga kirish qiymatini xavfsiz qiladi: foydalanuvchi kiritishidagi
// maxsus belgiler (., *, (, ), [, ], +, ?, ^, $, |) regex sifatida
// ishlamasligi kerak — aks holda qidiruv xato beradi yoki ReDoS bo'ladi.
// Masalan: "A.B" ismi "AXB" ni ham moslashtirardi.
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ============================================================
// PAYLOAD VALIDATSIYASI (QA-BUGFIX)
// ============================================================
// Muammo: Mongoose'da `min`/`max` validatorlari yo'q edi, shu sababli
// manfiy narx, manfiy ombor miqdori va 1e15 kabi absurd qiymatlar
// bazaga tushib qolardi. Eng xavflisi — "bir xil nomli tovar" merge
// yo'li: quantity: -50 yuborilsa, mavjud tovarning ombori KAMAYARDI.
// Endi barcha sonli maydonlar controllerga kirishda tekshiriladi.
const MAX_MONEY = 1e12; // 1 trillion so'm — real biznes chegarasidan ancha yuqori
const MAX_QUANTITY = 1e9;
const PRODUCT_NAME_MAX = 120;

const NUMERIC_RULES = {
  purchase_price: { label: "Tannarx", max: MAX_MONEY },
  selling_price: { label: "Sotuv narxi", max: MAX_MONEY },
  quantity: { label: "Miqdor", max: MAX_QUANTITY },
  minimum_quantity: { label: "Minimal miqdor", max: MAX_QUANTITY },
};

/**
 * @returns {string|null} xato xabari yoki null (valid).
 */
function validateProductPayload(body, { requireName = false } = {}) {
  if (requireName || body.product_name !== undefined) {
    if (typeof body.product_name !== "string" || !body.product_name.trim()) {
      return "Tovar nomini kiriting";
    }
    if (body.product_name.trim().length > PRODUCT_NAME_MAX) {
      return `Tovar nomi ${PRODUCT_NAME_MAX} belgidan oshmasligi kerak`;
    }
  }

  for (const [field, rule] of Object.entries(NUMERIC_RULES)) {
    const value = body[field];
    if (value === undefined) continue; // qisman update'da maydon yo'q bo'lishi mumkin

    if (typeof value !== "number" || !Number.isFinite(value)) {
      return `${rule.label} son bo'lishi kerak`;
    }
    if (value < 0) {
      return `${rule.label} manfiy bo'lmasligi kerak`;
    }
    if (value > rule.max) {
      return `${rule.label} juda katta qiymat`;
    }
  }

  if (body.unit !== undefined && !["dona", "kg"].includes(body.unit)) {
    return "O'lchov birligi faqat 'dona' yoki 'kg' bo'lishi mumkin";
  }

  if (
    body.currency !== undefined &&
    !["UZS", "USD"].includes(body.currency)
  ) {
    return "Valyuta faqat UZS yoki USD bo'lishi mumkin";
  }

  return null;
}

exports.createProduct = async (req, res) => {
  try {
    let { product_barcode } = req.body;
    if (product_barcode !== undefined) {
      product_barcode = normalizeBarcode(product_barcode);
      req.body.product_barcode = product_barcode;
    }

    const payloadError = validateProductPayload(req.body, { requireName: true });
    if (payloadError) {
      return res.status(400).json({ message: payloadError });
    }

    if (!mongoose.Types.ObjectId.isValid(req.body.category_id)) {
      return res.status(400).json({ message: "Kategoriya ID noto'g'ri" });
    }

    req.body.product_name = req.body.product_name.trim();

    // BUG FIX: bir xil nomli mahsulot bir necha marta kiritilsa, har safar
    // ALOHIDA hujjat yaratilar edi — chunki shtrix-kod tekshiruvi faqat
    // foydalanuvchi o'zi shtrix-kod kiritganda ishlaydi, avtomatik
    // generatsiya qilinganda esa har safar BOSHQACHA (vaqt+tasodifiy son)
    // bo'lgani uchun hech qachon mos kelmasdi. Endi mahsulot qo'shishdan
    // oldin xuddi shu nom (katta-kichik harfga qaramay) + xuddi shu
    // kategoriya bo'yicha mavjud mahsulot borligini tekshiramiz — bo'lsa,
    // yangi hujjat yaratmasdan, MAVJUDINING miqdorini oshiramiz (qayta
    // kirim/restock), narxlarini esa yangi kiritilgan qiymatga yangilaymiz.
    if (req.body.product_name && req.body.category_id) {
      const duplicateProduct = await Product.findOne({
        store_id: req.user.store_id,
        category_id: req.body.category_id,
        product_name: {
          $regex: `^${escapeRegex(req.body.product_name.trim())}$`,
          $options: "i",
        },
      });

      if (duplicateProduct) {
        const addedQuantity = Number(req.body.quantity) || 0;

        duplicateProduct.quantity =
          (Number(duplicateProduct.quantity) || 0) + addedQuantity;

        if (req.body.purchase_price !== undefined) {
          duplicateProduct.purchase_price = req.body.purchase_price;
        }
        if (req.body.selling_price !== undefined) {
          duplicateProduct.selling_price = req.body.selling_price;
        }
        if (req.body.minimum_quantity !== undefined) {
          duplicateProduct.minimum_quantity = req.body.minimum_quantity;
        }
        if (req.body.unit !== undefined) {
          duplicateProduct.unit = req.body.unit;
        }
        if (req.body.images && req.body.images.length) {
          duplicateProduct.images = req.body.images;
        }

        await duplicateProduct.save();

        return res.status(200).json({
          message: `"${duplicateProduct.product_name}" mahsuloti allaqachon mavjud edi — miqdori ${addedQuantity} ga oshirildi`,
          product: duplicateProduct,
        });
      }
    }


    // Shtrix-kod frontend tomonidan yuborilmasa, avtomatik generatsiya qilamiz
    if (!product_barcode) {
      product_barcode = `AUTO-${Date.now()}-${Math.floor(
        Math.random() * 10000,
      )}`;
      req.body.product_barcode = product_barcode;
    } else {
      const existingProduct = await Product.findOne({
        product_barcode,
        store_id: req.user.store_id,
      });

      if (existingProduct) {
        return res.status(400).json({
          message: `${product_barcode}: ushbu barkod bilan tovar mavjud`,
        });
      }
    }

    req.body.store_id = req.user.store_id;

    // Mass-assignment himoyasi: req.body to'g'ridan-to'g'ri o'tkazilmaydi,
    // faqat schema'da ruxsat etilgan maydonlar olinadi (store_id esa
    // JWT'dan, doim joriy do'kon qo'yiladi).
    const product = await Product.create({
      store_id: req.user.store_id,
      product_name: req.body.product_name,
      product_barcode: req.body.product_barcode,
      category_id: req.body.category_id,
      purchase_price: req.body.purchase_price,
      selling_price: req.body.selling_price,
      currency: req.body.currency === "USD" ? "USD" : "UZS",
      quantity: req.body.quantity,
      minimum_quantity: req.body.minimum_quantity,
      unit: req.body.unit,
      images: req.body.images,
    });

    return res
      .status(200)
      .json({ message: "Tovar muvaffaqiyatli yaratildi", product });
  } catch (err) {
    console.log(err.message);
    return res.status(500).json({ message: err.message });
  }
};

exports.updateProduct = async (req, res) => {
  try {
    const { product_id } = req.query;
    if (!product_id || !mongoose.Types.ObjectId.isValid(product_id)) {
      return res.status(400).json({ message: "Tovar ID noto'g'ri" });
    }

    let { product_barcode } = req.body;

    if (product_barcode !== undefined) {
      product_barcode = normalizeBarcode(product_barcode);
      req.body.product_barcode = product_barcode;
    }

    const payloadError = validateProductPayload(req.body);
    if (payloadError) {
      return res.status(400).json({ message: payloadError });
    }

    if (req.body.product_name !== undefined) {
      req.body.product_name = req.body.product_name.trim();
    }

    if (
      req.body.category_id !== undefined &&
      !mongoose.Types.ObjectId.isValid(req.body.category_id)
    ) {
      return res.status(400).json({ message: "Kategoriya ID noto'g'ri" });
    }

    if (product_barcode) {
      const existingProduct = await Product.findOne({
        product_barcode,
        _id: { $ne: product_id },
        store_id: req.user.store_id,
      });

      if (existingProduct) {
        return res.status(400).json({
          message: `${product_barcode}: ushbu barkod bilan tovar mavjud`,
        });
      }
    } else {
      delete req.body.product_barcode;
    }

    req.body.store_id = req.user.store_id;

    // Mass-assignment himoyasi: faqat ruxsat etilgan maydonlar yangilanadi.
    const updateFields = {
      product_name: req.body.product_name,
      product_barcode: req.body.product_barcode,
      category_id: req.body.category_id,
      purchase_price: req.body.purchase_price,
      selling_price: req.body.selling_price,
      currency: req.body.currency,
      quantity: req.body.quantity,
      minimum_quantity: req.body.minimum_quantity,
      unit: req.body.unit,
      images: req.body.images,
    };
    // Frontend qisman payload yuborishi mumkin — undefined maydonlar
    // yangilanmasin ($set orqali nullga aylanmasin).
    for (const key of Object.keys(updateFields)) {
      if (updateFields[key] === undefined) delete updateFields[key];
    }

    const product = await Product.findOneAndUpdate(
      {
        _id: product_id,
        store_id: req.user.store_id,
      },
      updateFields,
      {
        new: true,
      },
    );

    if (!product) {
      return res.status(400).json({
        message: "Tovar topilmadi",
      });
    }

    return res
      .status(200)
      .json({ message: "Tovar muvaffaqiyatli tahrirlandi", product });
  } catch (err) {
    console.log(err.message);
    return res.status(500).json({ message: err.message });
  }
};

exports.addStock = async (req, res) => {
  try {
    const { product_id } = req.query;
    if (!product_id || !mongoose.Types.ObjectId.isValid(product_id)) {
      return res.status(400).json({ message: "Tovar ID noto'g'ri" });
    }
    const { adding_quantity } = req.body;
    if (adding_quantity <= 0) {
      return res.status(400).json({
        message: "Qo'shilayotgan miqdor 0 dan katta bo'lishi kerak",
      });
    }
    const product = await Product.findOneAndUpdate(
      { _id: product_id, store_id: req.user.store_id },
      { $inc: { quantity: adding_quantity } },
      { new: true },
    );
    if (!product) {
      return res.status(404).json({
        message: "Tovar topilmadi",
      });
    }

    return res
      .status(200)
      .json({ message: "Tovar miqdori muvaffaqiyatli oshirildi", product });
  } catch (err) {
    console.log(err.message);
    return res.status(500).json({ message: err.message });
  }
};

exports.deleteProduct = async (req, res) => {
  try {
    const { product_id } = req.query;
    if (!product_id || !mongoose.Types.ObjectId.isValid(product_id)) {
      return res.status(400).json({ message: "Tovar ID noto'g'ri" });
    }

    const product = await Product.findOneAndDelete({
      _id: product_id,
      store_id: req.user.store_id,
    });

    if (!product) {
      return res.status(404).json({
        message: "Tovar topilmadi",
      });
    }

    return res.status(200).json({ message: "Tovar muvaffaqiyatli o'chirildi" });
  } catch (err) {
    console.log(err.message);
    return res.status(500).json({ message: err.message });
  }
};

exports.getProducts = async (req, res) => {
  try {
    const {
      product_name,
      product_barcode,
      category_id,
      sort_type,
      sort_order,
      page = 1,
      limit = 20,
    } = req.query;

    const filter = {
      store_id: req.user.store_id,
    };

    if (product_name) {
      // escapeRegex: "." kabi belgilar regex sifatida ishlamasligi kerak.
      filter.product_name = {
        $regex: escapeRegex(product_name),
        $options: "i",
      };
    }

    if (product_barcode) {
      filter.product_barcode = {
        $regex: escapeRegex(product_barcode),
        $options: "i",
      };
    }

    if (category_id) {
      if (!mongoose.Types.ObjectId.isValid(category_id)) {
        return res.status(400).json({
          message: "category_id noto'g'ri",
        });
      }

      filter.category_id = new mongoose.Types.ObjectId(category_id);
    }

    const allowedSortFields = [
      "purchase_price",
      "selling_price",
      "quantity",
      "minimum_quantity",
    ];

    let sort = { createdAt: -1 };

    if (sort_type) {
      if (!allowedSortFields.includes(sort_type)) {
        return res.status(400).json({
          message: `sort_type noto'g'ri. Ruxsat etilgan qiymatlar: ${allowedSortFields.join(", ")}`,
        });
      }

      const direction = sort_order === "descending" ? -1 : 1;

      sort = {
        [sort_type]: direction,
      };
    }

    // Pagination
    const currentPage = Math.max(Number(page) || 1, 1);
    const perPage = Math.min(Math.max(Number(limit) || 20, 1), 100);

    const skip = (currentPage - 1) * perPage;

    const [products, total] = await Promise.all([
      Product.find(filter)
        .populate("category_id", "category_name")
        .sort(sort)
        .skip(skip)
        .limit(perPage)
        .lean(),

      Product.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: products,
      pagination: {
        page: currentPage,
        limit: perPage,
        total,
        total_pages: Math.ceil(total / perPage),
      },
    });
  } catch (err) {
    console.log(err.message);

    return res.status(500).json({
      message: err.message,
    });
  }
};

// YANGI: Shtrix-kod skaneri uchun aniq (exact) qidiruv.
// Sotuv ekranidagi skanerlash oqimi regex/pagination'li /get o'rniga
// shu endpointdan foydalanadi — faqat joriy do'kon (store_id) doirasida,
// aniq moslik bilan. Boshqa do'konning tovari hech qachon qaytarilmaydi.
exports.getProductByBarcode = async (req, res) => {
  try {
    const barcode = normalizeBarcode(req.params.barcode);

    if (!barcode) {
      return res.status(400).json({
        message: "Shtrix-kod ko'rsatilmagan",
      });
    }

    const product = await Product.findOne({
      store_id: req.user.store_id,
      product_barcode: barcode,
    }).populate("category_id", "category_name");

    if (!product) {
      return res.status(404).json({
        message: "Bu shtrix-kod bo'yicha mahsulot topilmadi",
      });
    }

    return res.status(200).json({
      success: true,
      product,
    });
  } catch (err) {
    console.log(err.message);

    return res.status(500).json({
      message: err.message,
    });
  }
};
