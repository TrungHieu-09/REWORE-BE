import "dotenv/config";
import bcrypt from "bcryptjs";
import { ProductCondition, Prisma } from ".prisma/client";
import { prisma } from "../src/lib/prisma";

type PremiumSellerSeed = {
  shopName: string;
  email: string;
  purchaseTime: string;
  durationMonths: 1 | 3 | 6;
  durationDays: 30 | 90 | 180;
  amount: number;
};

type FreeSellerSeed = {
  shopName: string;
  email: string;
};

const PREMIUM_SELLERS: PremiumSellerSeed[] = [
  { shopName: "Give Away Vietnam", email: "giveawayvietnam.store@gmail.com", purchaseTime: "2026-12-04T14:40:00+07:00", durationMonths: 6, durationDays: 180, amount: 450000 },
  { shopName: "3Bich Vintage", email: "3bichvintage.vn@gmail.com", purchaseTime: "2026-12-04T14:45:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "Chăn Con Công Vintage", email: "chanconcongvintage@gmail.com", purchaseTime: "2026-12-04T14:46:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "Joolux Secondhand", email: "jooluxsecondhand@gmail.com", purchaseTime: "2026-12-04T14:50:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "2nd STREET", email: "2ndstreet.vintage@gmail.com", purchaseTime: "2026-12-04T15:05:00+07:00", durationMonths: 3, durationDays: 90, amount: 225000 },
  { shopName: "Cáo Vintage", email: "caovintage.saigon@gmail.com", purchaseTime: "2026-12-04T15:17:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "RAGTAG Tokyo", email: "ragtagtokyo.archive@gmail.com", purchaseTime: "2026-12-04T15:25:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "The Consignista", email: "theconsignista.vn@gmail.com", purchaseTime: "2026-12-04T15:38:00+07:00", durationMonths: 3, durationDays: 90, amount: 225000 },
  { shopName: "Beyond Retro", email: "beyondretro.vintage@gmail.com", purchaseTime: "2026-12-04T18:42:00+07:00", durationMonths: 3, durationDays: 90, amount: 225000 },
  { shopName: "BerBerJin Vintage", email: "berberjinvintage@gmail.com", purchaseTime: "2026-12-05T07:06:00+07:00", durationMonths: 3, durationDays: 90, amount: 225000 },
  { shopName: "Lọ Mọ Vintage", email: "lomovintage.store@gmail.com", purchaseTime: "2026-12-05T09:08:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "Buffalo Exchange", email: "buffaloexchange.thrift@gmail.com", purchaseTime: "2026-12-05T09:09:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "Beacon's Closet", email: "beaconscloset.vintage@gmail.com", purchaseTime: "2026-12-05T09:09:37+07:00", durationMonths: 3, durationDays: 90, amount: 225000 },
  { shopName: "Vựa 2hand Sài Gòn", email: "vua2handsaigon@gmail.com", purchaseTime: "2026-12-05T09:10:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "Kilo Shop Paris", email: "kiloshopparis.vintage@gmail.com", purchaseTime: "2026-12-05T09:15:16+07:00", durationMonths: 6, durationDays: 180, amount: 450000 },
  { shopName: "Maniac Vintage", email: "maniacvintage.vn@gmail.com", purchaseTime: "2026-12-05T09:20:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "Round Two Vintage", email: "roundtwovintage.store@gmail.com", purchaseTime: "2026-12-05T10:31:00+07:00", durationMonths: 3, durationDays: 90, amount: 225000 },
  { shopName: "Thrift & Chill Saigon", email: "thriftandchillsaigon@gmail.com", purchaseTime: "2026-12-05T11:49:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "Tổ Kén Vintage", email: "tokenvintage.vn@gmail.com", purchaseTime: "2026-12-05T12:02:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
  { shopName: "Hẻm Vintage Store", email: "hemvintagestore@gmail.com", purchaseTime: "2026-12-05T12:08:00+07:00", durationMonths: 1, durationDays: 30, amount: 75000 },
];

const FREE_SELLERS: FreeSellerSeed[] = [
  { shopName: "Kindal Used Clothing", email: "kindalusedclothing@gmail.com" },
  { shopName: "Kinji Harajuku", email: "kinjiharajuku.thrift@gmail.com" },
  { shopName: "Crossroads Trading", email: "crossroadstrading.2hand@gmail.com" },
  { shopName: "Rokit Vintage", email: "rokitvintage.store@gmail.com" },
  { shopName: "Episode Vintage", email: "episodevintage.shop@gmail.com" },
  { shopName: "Kho Hàng Thùng Sài Gòn", email: "khohangthungsaigon@gmail.com" },
  { shopName: "Sida House Vintage", email: "sidahousevintage@gmail.com" },
  { shopName: "2hand Station", email: "2handstation.vn@gmail.com" },
  { shopName: "Cũ Kỹ Vintage", email: "cukyvintage.saigon@gmail.com" },
  { shopName: "Oldies Thrift Saigon", email: "oldiesthriftsaigon@gmail.com" },
];

const VIETNAMESE_LAST_NAMES = [
  "Nguyễn", "Trần", "Lê", "Phạm", "Hoàng", "Huỳnh", "Phan", "Vũ", "Võ", "Đặng",
];
const VIETNAMESE_MIDDLE_NAMES = [
  "Minh", "Thảo", "Hoàng", "Gia", "Khánh", "Ngọc", "Thanh", "Tuấn", "Anh", "Quốc",
];
const VIETNAMESE_FIRST_NAMES = [
  "An", "Bình", "Châu", "Dũng", "Hà", "Huy", "Khoa", "Linh", "Mai", "Nam",
  "Nhi", "Phong", "Phương", "Quân", "Trang", "Tú", "Uyên", "Vinh", "Vy", "Yến",
];

const SHOP_PICKUP_ADDRESSES = [
  "42 Lý Tự Trọng, Bến Nghé, Quận 1, TP.HCM",
  "118 Nguyễn Trãi, Phường Bến Thành, Quận 1, TP.HCM",
  "25 Trần Quang Diệu, Phường 14, Quận 3, TP.HCM",
  "67 Võ Văn Tần, Phường 6, Quận 3, TP.HCM",
  "14 Thảo Điền, Thành phố Thủ Đức, TP.HCM",
  "89 Đặng Thị Nhu, Nguyễn Thái Bình, Quận 1, TP.HCM",
  "33 Phan Xích Long, Phú Nhuận, TP.HCM",
  "210 Cách Mạng Tháng 8, Quận 10, TP.HCM",
  "15 Nhà Chung, Hàng Trống, Hoàn Kiếm, Hà Nội",
  "56 Phố Huế, Hai Bà Trưng, Hà Nội",
];

const BANK_NAMES = ["Vietcombank", "Techcombank", "MBBank", "ACB", "TPBank", "VPBank"];

type CatalogTemplate = {
  title: string;
  category: string;
  brand: string;
  size: string;
  color: string;
  condition: ProductCondition;
  price: number;
  image: string;
  description: string;
  tags: string[];
};

const PRODUCT_TEMPLATES: CatalogTemplate[] = [
  {
    title: "Áo khoác Denim Type II Selvedge Vintage",
    category: "Jackets",
    brand: "Levi's Vintage",
    size: "M",
    color: "Indigo Wash",
    condition: "LIKE_NEW",
    price: 780000,
    image: "https://images.unsplash.com/photo-1512436991641-6745cdb1723f?auto=format&fit=crop&w=900&q=80",
    description: "Áo khoác denim biên vải Nhật tuyển chọn, đường chỉ vàng cổ điển, phom boxy gọn gàng, còn mới trên 92%.",
    tags: ["denim", "vintage", "jacket", "selvedge"],
  },
  {
    title: "Áo Trench Coat Dạ Lông Cừu Camel",
    category: "Jackets",
    brand: "Burberry Vintage",
    size: "L",
    color: "Camel",
    condition: "LIKE_NEW",
    price: 1450000,
    image: "https://images.unsplash.com/photo-1544441893-675973e31985?auto=format&fit=crop&w=900&q=80",
    description: "Trench coat 2hand dáng dài thanh lịch, chất dạ mịn giữ ấm tốt, cúc sừng nguyên bản không sờn rách.",
    tags: ["trench-coat", "wool", "camel", "secondhand"],
  },
  {
    title: "Áo khoác Da Biker Khóa Xéo Cổ Điển",
    category: "Jackets",
    brand: "Schott NYC",
    size: "M",
    color: "Đen",
    condition: "GOOD",
    price: 1320000,
    image: "https://images.unsplash.com/photo-1551028719-00167b16eac5?auto=format&fit=crop&w=900&q=80",
    description: "Áo da thật 2hand mềm mại, khóa kim loại YKK hoạt động mượt, patina nhẹ tự nhiên rất bụi bặm.",
    tags: ["leather", "biker", "jacket", "archival"],
  },
  {
    title: "Áo khoác Bomber Nâu Gạch Workwear",
    category: "Jackets",
    brand: "Carhartt WIP",
    size: "L",
    color: "Nâu Gạch",
    condition: "GOOD",
    price: 690000,
    image: "https://images.unsplash.com/photo-1591047139829-d91aecb6caea?auto=format&fit=crop&w=900&q=80",
    description: "Bomber canvas dày dặn chuẩn workwear, bo gấu chắc chắn, lót chần bông nhẹ mặc thu đông rất đẹp.",
    tags: ["bomber", "carhartt", "workwear"],
  },
  {
    title: "Áo Blazer Wool Dựng Phom Ý",
    category: "Jackets",
    brand: "Ralph Lauren",
    size: "M",
    color: "Than Chì",
    condition: "LIKE_NEW",
    price: 920000,
    image: "https://images.unsplash.com/photo-1507679799987-c73779587ccf?auto=format&fit=crop&w=900&q=80",
    description: "Blazer 2hand dệt len cao cấp, vai rủ nhẹ tự nhiên, lót lụa sạch đẹp không lỗi nhỏ.",
    tags: ["blazer", "tailored", "vintage"],
  },
  {
    title: "Áo khoác Da Lộn Lót Lông Aviator",
    category: "Jackets",
    brand: "Avirex",
    size: "L",
    color: "Nâu Đất",
    condition: "GOOD",
    price: 1180000,
    image: "https://images.unsplash.com/photo-1559551409-dadc959f76b8?auto=format&fit=crop&w=900&q=80",
    description: "Áo phi công da lộn vintage lót lông cừu nhân tạo ấm áp, giữ dáng tốt.",
    tags: ["aviator", "suede", "winter"],
  },
  {
    title: "Sơ Mi Flannel Kẻ Caro Mỹ Thập Niên 90",
    category: "Shirts",
    brand: "Pendleton",
    size: "M",
    color: "Đỏ Đô / Xanh Navy",
    condition: "GOOD",
    price: 340000,
    image: "https://images.unsplash.com/photo-1598033129183-c4f50c736f10?auto=format&fit=crop&w=900&q=80",
    description: "Sơ mi flannel cotton dệt dày dặn, màu caro trầm vintage cực dễ layer cùng áo thun trắng.",
    tags: ["flannel", "shirt", "90s", "americana"],
  },
  {
    title: "Sơ Mi Oxford Trắng Dáng Rộng Retro",
    category: "Shirts",
    brand: "Brooks Brothers",
    size: "L",
    color: "Trắng Kem",
    condition: "LIKE_NEW",
    price: 290000,
    image: "https://images.unsplash.com/photo-1602810318383-e386cc2a3ccf?auto=format&fit=crop&w=900&q=80",
    description: "Áo sơ mi Oxford cotton đứng form, cổ cài nút button-down chuẩn preppy.",
    tags: ["oxford", "shirt", "preppy"],
  },
  {
    title: "Sơ Mi Linen Cổ Cuba Phối Mùa Hè",
    category: "Shirts",
    brand: "Polo Vintage",
    size: "M",
    color: "Be Nhạt",
    condition: "LIKE_NEW",
    price: 320000,
    image: "https://images.unsplash.com/photo-1589310243389-96a5483213a8?auto=format&fit=crop&w=900&q=80",
    description: "Chất liệu linen thoáng mát, phom relaxed fit mặc đi biển hoặc dạo phố cuối tuần.",
    tags: ["linen", "cuban-collar", "shirt"],
  },
  {
    title: "Áo Thun Graphic Tee Mèo Thần Tài 2hand",
    category: "Shirts",
    brand: "Harajuku Thrift",
    size: "L",
    color: "Trắng Sữa",
    condition: "GOOD",
    price: 220000,
    image: "https://images.unsplash.com/photo-1576566588028-4147f3842f27?auto=format&fit=crop&w=900&q=80",
    description: "Áo thun cotton 100% single stitch mềm mịn, hình in nét không nứt gãy.",
    tags: ["tee", "graphic", "harajuku"],
  },
  {
    title: "Áo Thun Đen Wash Bạc Boxy Vintage",
    category: "Shirts",
    brand: "Fruit of the Loom",
    size: "M",
    color: "Đen Wash",
    condition: "GOOD",
    price: 180000,
    image: "https://images.unsplash.com/photo-1583743814966-8936f5b7be1a?auto=format&fit=crop&w=900&q=80",
    description: "Phôi áo Mỹ 2hand wash charcoal nhẹ đều màu, cổ áo tròn ôm vừa vặn.",
    tags: ["vintage-tee", "boxy", "charcoal"],
  },
  {
    title: "Quần Jean Levi's 501 Ống Suông Xanh Wash",
    category: "Denim",
    brand: "Levi's",
    size: "31",
    color: "Light Blue",
    condition: "GOOD",
    price: 520000,
    image: "https://images.unsplash.com/photo-1576995853123-5a10305d93c0?auto=format&fit=crop&w=900&q=80",
    description: "Quần jean 501 nút cài truyền thống, màu wash bạc tự nhiên cực kỳ dễ phối giày sneaker và boot.",
    tags: ["levis-501", "denim", "jeans"],
  },
  {
    title: "Quần Jean Raw Indigo Dáng Straight",
    category: "Denim",
    brand: "Edwin Japan",
    size: "32",
    color: "Raw Indigo",
    condition: "LIKE_NEW",
    price: 640000,
    image: "https://images.unsplash.com/photo-1542272604-787c3835535d?auto=format&fit=crop&w=900&q=80",
    description: "Denim Nhật bản vải dày 13.5oz lên nếp đẹp, lai quần còn nguyên bản.",
    tags: ["edwin", "japanese-denim", "straight"],
  },
  {
    title: "Quần Cargo Túi Hộp Vải Ripstop Quân Đội",
    category: "Denim",
    brand: "Rothco Surplus",
    size: "30",
    color: "Rêu Olive",
    condition: "GOOD",
    price: 410000,
    image: "https://images.unsplash.com/photo-1624378439575-d8705ad7ae80?auto=format&fit=crop&w=900&q=80",
    description: "Quần cargo 6 túi hộp dây rút gấu, vải ripstop chống rách cực bền.",
    tags: ["cargo", "military", "olive"],
  },
  {
    title: "Quần Tây Xếp Ly Vintage Ống Rộng",
    category: "Denim",
    brand: "Comme des Garçons",
    size: "31",
    color: "Xám Tro",
    condition: "LIKE_NEW",
    price: 580000,
    image: "https://images.unsplash.com/photo-1594633312681-425c7b97ccd1?auto=format&fit=crop&w=900&q=80",
    description: "Quần tây 2 ly dáng suông thanh lịch, chất vải wool pha rủ đẹp.",
    tags: ["trousers", "pleated", "menswear"],
  },
  {
    title: "Hoodie Nỉ Bông Heavyweight Vintage Mỹ",
    category: "Hoodies",
    brand: "Champion Reverse Weave",
    size: "L",
    color: "Xám Tiêu",
    condition: "GOOD",
    price: 480000,
    image: "https://images.unsplash.com/photo-1556905055-8f358a7a47b2?auto=format&fit=crop&w=900&q=80",
    description: "Hoodie Reverse Weave nỉ dày đứng mũ, bo tay chắc chắn, mặc oversize cực đẹp.",
    tags: ["hoodie", "champion", "reverse-weave"],
  },
  {
    title: "Sweater Len Cổ Tròn Tối Giản Kem",
    category: "Hoodies",
    brand: "Uniqlo U Vintage",
    size: "M",
    color: "Trắng Kem",
    condition: "LIKE_NEW",
    price: 260000,
    image: "https://images.unsplash.com/photo-1620799140408-edc6dcb6d633?auto=format&fit=crop&w=900&q=80",
    description: "Sweater cotton dệt mịn không xù lông, màu kem nhã nhặn.",
    tags: ["sweater", "knitwear", "cream"],
  },
  {
    title: "Áo Len Đan Móc Thủ Công Boho Vintage",
    category: "Hoodies",
    brand: "Artisan Thrift",
    size: "M",
    color: "Be Sữa",
    condition: "LIKE_NEW",
    price: 390000,
    image: "https://images.unsplash.com/photo-1434389677669-e08b4cac3105?auto=format&fit=crop&w=900&q=80",
    description: "Áo len họa tiết vặn thừng thủ công độc bản, độ mới cao.",
    tags: ["knit", "boho", "handmade"],
  },
  {
    title: "Đầm Lụa Hai Dây Bias Cut Thập Niên 90",
    category: "Dresses",
    brand: "Theory Archive",
    size: "S",
    color: "Champagne",
    condition: "LIKE_NEW",
    price: 620000,
    image: "https://images.unsplash.com/photo-1595777457583-95e059d581b8?auto=format&fit=crop&w=900&q=80",
    description: "Váy slip dress lụa satin cắt xéo tôn dáng, không xước vải.",
    tags: ["slip-dress", "silk", "90s"],
  },
  {
    title: "Đầm Midi Hoa Nhí Vintage Pháp",
    category: "Dresses",
    brand: "Rouje Paris",
    size: "M",
    color: "Hồng Đất",
    condition: "LIKE_NEW",
    price: 540000,
    image: "https://images.unsplash.com/photo-1515372039744-b8f02a3ae446?auto=format&fit=crop&w=900&q=80",
    description: "Đầm midi cổ V nhẹ nhàng phong cách Parisian vintage, chất vải mềm bay.",
    tags: ["dress", "floral", "parisian"],
  },
  {
    title: "Đầm Đen Little Black Dress Cổ Điển",
    category: "Dresses",
    brand: "COS Archive",
    size: "S",
    color: "Đen Tuyền",
    condition: "LIKE_NEW",
    price: 490000,
    image: "https://images.unsplash.com/photo-1539008835657-9e8e9680c956?auto=format&fit=crop&w=900&q=80",
    description: "Thiết kế tối giản vượt thời gian, dễ diện đi tiệc hoặc công sở.",
    tags: ["lbd", "minimal", "dress"],
  },
  {
    title: "Túi Đeo Vai Da Bò Thật Vintage Ý",
    category: "Bags",
    brand: "Coach Vintage",
    size: "One Size",
    color: "Nâu Cánh Gián",
    condition: "GOOD",
    price: 890000,
    image: "https://images.unsplash.com/photo-1584917865442-de89df76afd3?auto=format&fit=crop&w=900&q=80",
    description: "Túi Coach da bò nguyên tấm dẻo đẹp, khóa đồng sáng bóng, kèm dây đeo nguyên zin.",
    tags: ["leather-bag", "coach", "vintage-bag"],
  },
  {
    title: "Túi Tote Da Mềm Phom Công Sở Retro",
    category: "Bags",
    brand: "Fossil Archive",
    size: "One Size",
    color: "Đen Bóng",
    condition: "LIKE_NEW",
    price: 740000,
    image: "https://images.unsplash.com/photo-1548036328-c9fa89d128fa?auto=format&fit=crop&w=900&q=80",
    description: "Túi tote đựng vừa laptop 14 inch, da thật bền chắc, lót trong sạch tinh.",
    tags: ["tote", "leather", "bag"],
  },
  {
    title: "Túi Đeo Chéo Canvas Quân Đội Nhật",
    category: "Bags",
    brand: "Porter Yoshida",
    size: "One Size",
    color: "Đen",
    condition: "GOOD",
    price: 680000,
    image: "https://images.unsplash.com/photo-1553062407-98eeb64c6a62?auto=format&fit=crop&w=900&q=80",
    description: "Túi Porter Made in Japan siêu bền, khóa kéo trơn tru, nhiều ngăn tiện dụng.",
    tags: ["porter", "crossbody", "japanese"],
  },
  {
    title: "Giày Boot Da Nâu Cổ Lửng Buộc Dây",
    category: "Accessories",
    brand: "Dr. Martens",
    size: "41",
    color: "Nâu Đậm",
    condition: "GOOD",
    price: 850000,
    image: "https://images.unsplash.com/photo-1608256246200-53e635b5b65f?auto=format&fit=crop&w=900&q=80",
    description: "Boot da Goodyear welt đế còn dày trên 85%, mũi giày tròn cổ điển.",
    tags: ["boots", "leather-shoes", "heritage"],
  },
  {
    title: "Giày Sneaker Canvas Cổ Thấp Vintage",
    category: "Accessories",
    brand: "Converse 70s",
    size: "40",
    color: "Trắng Ngà / Đỏ",
    condition: "GOOD",
    price: 420000,
    image: "https://images.unsplash.com/photo-1607522370275-f14206abe5d3?auto=format&fit=crop&w=900&q=80",
    description: "Converse Chuck 70 đế ngà vintage, vải canvas dày dặn sạch sẽ.",
    tags: ["sneakers", "converse", "retro"],
  },
];

const AUCTION_CATALOG = [
  {
    sellerIndex: 0, // Give Away Vietnam (Dec 4 14:40)
    kind: "ENDED" as const,
    title: "Áo Trench Coat Wool Hàng Hiệu Đấu Giá Độc Bản",
    category: "Jackets",
    brand: "Burberry Archive",
    size: "L",
    color: "Beige",
    condition: "LIKE_NEW" as ProductCondition,
    startPrice: 600000,
    bids: [650000, 720000, 810000, 890000, 960000],
    startTime: "2026-12-04T16:30:00+07:00",
    endTime: "2026-12-05T08:30:00+07:00",
    image: "https://images.unsplash.com/photo-1548883354-7622d03aca27?auto=format&fit=crop&w=900&q=80",
  },
  {
    sellerIndex: 4, // 2nd STREET (Dec 4 15:05)
    kind: "ENDED" as const,
    title: "Áo Khoác Da Biker Schott Vintage Mỹ 1995",
    category: "Jackets",
    brand: "Schott NYC",
    size: "M",
    color: "Đen",
    condition: "GOOD" as ProductCondition,
    startPrice: 750000,
    bids: [800000, 880000, 950000, 1080000],
    startTime: "2026-12-04T17:15:00+07:00",
    endTime: "2026-12-05T10:15:00+07:00",
    image: "https://images.unsplash.com/photo-1520975954732-35dd22299614?auto=format&fit=crop&w=900&q=80",
  },
  {
    sellerIndex: 7, // The Consignista (Dec 4 15:38)
    kind: "ENDED" as const,
    title: "Túi Xách Da Coach Saddle Bag Đời Cổ",
    category: "Bags",
    brand: "Coach 1941",
    size: "One Size",
    color: "Nâu Bò",
    condition: "LIKE_NEW" as ProductCondition,
    startPrice: 500000,
    bids: [550000, 620000, 700000, 760000],
    startTime: "2026-12-04T18:00:00+07:00",
    endTime: "2026-12-05T11:45:00+07:00",
    image: "https://images.unsplash.com/photo-1590874103328-eac38a683ce7?auto=format&fit=crop&w=900&q=80",
  },
  {
    sellerIndex: 8, // Beyond Retro (Dec 4 18:42)
    kind: "LIVE" as const,
    title: "Áo Khoác Denim Levi's Big E Selvedge Sưu Tầm",
    category: "Jackets",
    brand: "Levi's LVC",
    size: "L",
    color: "Dark Indigo",
    condition: "LIKE_NEW" as ProductCondition,
    startPrice: 700000,
    bids: [750000, 820000, 900000, 980000, 1050000],
    startTime: "2026-12-05T09:00:00+07:00",
    hoursUntilEnd: 18,
    image: "https://images.unsplash.com/photo-1512436991641-6745cdb1723f?auto=format&fit=crop&w=900&q=80",
  },
  {
    sellerIndex: 9, // BerBerJin Vintage (Dec 5 07:06)
    kind: "LIVE" as const,
    title: "Hoodie Champion Reverse Weave 90s Made in USA",
    category: "Hoodies",
    brand: "Champion",
    size: "L",
    color: "Navy Wash",
    condition: "GOOD" as ProductCondition,
    startPrice: 400000,
    bids: [450000, 500000, 560000, 620000],
    startTime: "2026-12-05T10:00:00+07:00",
    hoursUntilEnd: 26,
    image: "https://images.unsplash.com/photo-1556905055-8f358a7a47b2?auto=format&fit=crop&w=900&q=80",
  },
  {
    sellerIndex: 14, // Kilo Shop Paris (Dec 5 09:15:16)
    kind: "LIVE" as const,
    title: "Túi Da Tote Celine Vintage Phom Lớn",
    category: "Bags",
    brand: "Celine Paris",
    size: "One Size",
    color: "Nâu Cognac",
    condition: "GOOD" as ProductCondition,
    startPrice: 900000,
    bids: [980000, 1060000, 1140000, 1220000, 1300000],
    startTime: "2026-12-05T11:30:00+07:00",
    hoursUntilEnd: 36,
    image: "https://images.unsplash.com/photo-1566150905458-1bf1fc113f0d?auto=format&fit=crop&w=900&q=80",
  },
  {
    sellerIndex: 16, // Round Two Vintage (Dec 5 10:31)
    kind: "LIVE" as const,
    title: "Áo Khoác Da Lộn Aviator Shearling Cổ Điển",
    category: "Jackets",
    brand: "Avirex USA",
    size: "M",
    color: "Nâu Bò",
    condition: "LIKE_NEW" as ProductCondition,
    startPrice: 800000,
    bids: [850000, 920000, 990000],
    startTime: "2026-12-05T12:15:00+07:00",
    hoursUntilEnd: 44,
    image: "https://images.unsplash.com/photo-1559551409-dadc959f76b8?auto=format&fit=crop&w=900&q=80",
  },
];

const SHIPPING_ADDRESSES = [
  "128 Nguyễn Huệ, Bến Nghé, Quận 1, TP.HCM",
  "45 Võ Thị Sáu, Phường Đa Kao, Quận 1, TP.HCM",
  "212 Lê Văn Sỹ, Phường 14, Quận 3, TP.HCM",
  "79 Phan Đăng Lưu, Phường 7, Phú Nhuận, TP.HCM",
  "19 Xuân Thủy, Thảo Điền, Thủ Đức, TP.HCM",
  "104 Bà Triệu, Nguyễn Du, Hai Bà Trưng, Hà Nội",
  "52 Kim Mã, Ngọc Khánh, Ba Đình, Hà Nội",
  "310 Trần Phú, Hải Châu 1, Hải Châu, Đà Nẵng",
];

async function wipeNonAdminData() {
  console.log("=== [Bước 1] Reset toàn bộ dữ liệu phi-Admin (giữ nguyên ADMIN) ===");
  const adminCount = await prisma.user.count({ where: { role: "ADMIN" } });
  if (adminCount === 0) {
    throw new Error("Không tìm thấy tài khoản ADMIN nào trong DB. Hủy thao tác để tránh mất quyền quản trị.");
  }

  await prisma.$transaction(async (tx) => {
    await tx.paymentTransaction.deleteMany();
    await tx.payout.deleteMany();
    await tx.reputationEvent.deleteMany();
    await tx.storyReply.deleteMany();
    await tx.storyReaction.deleteMany();
    await tx.storyView.deleteMany();
    await tx.story.deleteMany();
    await tx.message.deleteMany();
    await tx.conversation.deleteMany();
    await tx.productHold.deleteMany();
    await tx.cartItem.deleteMany();
    await tx.wishlistItem.deleteMany();
    await tx.review.deleteMany();
    await tx.platformFeedback.deleteMany();
    await tx.bid.deleteMany();
    await tx.order.deleteMany();
    await tx.auction.deleteMany();
    await tx.product.deleteMany();
    await tx.report.deleteMany();
    await tx.adminActionLog.deleteMany();
    await tx.sellerStatusHistory.deleteMany();
    await tx.sellerSubscriptionRequest.deleteMany();
    await tx.sellerStaff.deleteMany();
    await tx.sellerProfile.deleteMany();
    await tx.emailOtp.deleteMany();
    await tx.user.deleteMany({ where: { role: { not: "ADMIN" } } });
  });

  const [
    remainingAdmins,
    remainingBuyers,
    remainingSellers,
    remainingProducts,
    remainingOrders,
    remainingSubs,
  ] = await Promise.all([
    prisma.user.count({ where: { role: "ADMIN" } }),
    prisma.user.count({ where: { role: "BUYER" } }),
    prisma.sellerProfile.count(),
    prisma.product.count(),
    prisma.order.count(),
    prisma.sellerSubscriptionRequest.count(),
  ]);

  console.log(
    `[Reset OK] ADMIN giữ lại=${remainingAdmins}, BUYER=${remainingBuyers}, SELLER=${remainingSellers}, Product=${remainingProducts}, Order=${remainingOrders}, Subscription=${remainingSubs}`
  );
}

async function main() {
  await wipeNonAdminData();
  if (process.argv.includes("--reset-only")) {
    console.log("Đã hoàn tất --reset-only.");
    return;
  }

  const admins = await prisma.user.findMany({
    where: { role: "ADMIN", isBanned: false },
    orderBy: { createdAt: "asc" },
    select: { id: true, email: true, name: true },
  });
  const primaryAdmin = admins.find((a) => a.email === "admin@rewore.vn") ?? admins[0];

  const passwordHash = await bcrypt.hash("123456", 10);
  const now = new Date();

  console.log("=== [Bước 2] Tạo 30 Seller (20 Premium + 10 Free) ===");

  const premiumSellerRecords: Array<{
    userId: string;
    profileId: string;
    shopName: string;
    email: string;
    purchasedAt: Date;
  }> = [];

  for (let i = 0; i < PREMIUM_SELLERS.length; i++) {
    const item = PREMIUM_SELLERS[i];
    const purchasedAt = new Date(item.purchaseTime);
    // Tạo tài khoản trước giờ mua gói 15–55 phút theo yêu cầu
    const leadMinutes = 15 + ((i * 7 + 5) % 41);
    const createdAt = new Date(purchasedAt.getTime() - leadMinutes * 60_000);
    const approvedAt = new Date(createdAt.getTime() + 5 * 60_000);
    const expiresAt = new Date(purchasedAt.getTime() + item.durationDays * 24 * 60 * 60 * 1000);
    const reportAt = new Date(purchasedAt.getTime() - 2 * 60_000);
    const bankName = BANK_NAMES[i % BANK_NAMES.length];
    const phone = `09${String(10000000 + i * 135791).slice(0, 8)}`;

    const user = await prisma.user.create({
      data: {
        email: item.email,
        password: passwordHash,
        name: item.shopName,
        phone,
        address: SHOP_PICKUP_ADDRESSES[i % SHOP_PICKUP_ADDRESSES.length],
        role: "SELLER",
        isVerified: true,
        isBanned: false,
        reputation: 92 + (i % 9),
        createdAt,
        updatedAt: purchasedAt,
      },
    });

    const profile = await prisma.sellerProfile.create({
      data: {
        userId: user.id,
        shopName: item.shopName,
        idCardFrontUrl: "https://images.unsplash.com/photo-1544441893-675973e31985?auto=format&fit=crop&w=900&q=80",
        idCardBackUrl: "https://images.unsplash.com/photo-1548883354-7622d03aca27?auto=format&fit=crop&w=900&q=80",
        bankAccountName: item.shopName.toUpperCase(),
        bankAccountNumber: `10360${String(10000 + i * 313)}`,
        bankName,
        pickupAddress: SHOP_PICKUP_ADDRESSES[i % SHOP_PICKUP_ADDRESSES.length],
        status: "APPROVED",
        subscriptionPlan: "PREMIUM",
        subscriptionExpiresAt: expiresAt,
        reviewedBy: primaryAdmin.id,
        reviewedAt: approvedAt,
        createdAt,
        updatedAt: purchasedAt,
      },
    });

    await prisma.sellerStatusHistory.create({
      data: {
        sellerProfileId: profile.id,
        fromStatus: "PENDING",
        toStatus: "APPROVED",
        actorId: primaryAdmin.id,
        reason: "Đã duyệt hồ sơ cửa hàng REWORE",
        createdAt: approvedAt,
      },
    });

    const packageMemo = `Premium ${item.durationMonths} thang`;
    const subReq = await prisma.sellerSubscriptionRequest.create({
      data: {
        sellerProfileId: profile.id,
        plan: "PREMIUM",
        durationMonths: item.durationMonths,
        amount: item.amount,
        paymentReference: packageMemo,
        note: `Đã thanh toán VietQR (${packageMemo}) - Admin đã duyệt`,
        status: "APPROVED",
        reviewedBy: primaryAdmin.id,
        reviewedAt: purchasedAt,
        createdAt: reportAt,
        updatedAt: purchasedAt,
      },
    });

    await prisma.adminActionLog.create({
      data: {
        adminId: primaryAdmin.id,
        actionType: "SELLER_SUBSCRIPTION_REQUEST_APPROVE",
        targetType: "SELLER_SUBSCRIPTION_REQUEST",
        targetId: subReq.id,
        note: `Kích hoạt gói Premium ${item.durationMonths} tháng (${item.durationDays} ngày) - ${item.amount.toLocaleString("vi-VN")} đ cho ${item.shopName}`,
        createdAt: purchasedAt,
      },
    });

    const conv = await prisma.conversation.create({
      data: {
        buyerId: primaryAdmin.id,
        sellerId: user.id,
        productId: null,
        lastMessageAt: purchasedAt,
        buyerReadAt: purchasedAt,
        sellerReadAt: purchasedAt,
        createdAt: reportAt,
      },
    });

    await prisma.message.createMany({
      data: [
        {
          conversationId: conv.id,
          senderId: user.id,
          body: [
            `[Báo cáo chuyển khoản - Gói Seller Premium ${item.durationMonths} tháng]`,
            `Shop: ${item.shopName}`,
            `Số tiền: ${item.amount.toLocaleString("vi-VN")} đ`,
            `Nội dung CK: ${packageMemo}`,
            `Vui lòng Admin kiểm tra và kích hoạt gói Premium cho shop.`,
          ].join("\n"),
          createdAt: reportAt,
        },
        {
          conversationId: conv.id,
          senderId: primaryAdmin.id,
          body: [
            `[Đã kích hoạt gói Seller Premium ${item.durationMonths} tháng]`,
            `Shop: ${item.shopName}`,
            `Nội dung CK: ${packageMemo}`,
            `Admin đã kiểm tra chuyển khoản và kích hoạt thành công gói Premium (${item.durationDays} ngày). Hiệu lực đến: ${expiresAt.toLocaleDateString("vi-VN")}.`,
          ].join("\n"),
          createdAt: purchasedAt,
        },
      ],
    });

    premiumSellerRecords.push({
      userId: user.id,
      profileId: profile.id,
      shopName: item.shopName,
      email: item.email,
      purchasedAt,
    });
  }

  const freeSellerRecords: Array<{
    userId: string;
    profileId: string;
    shopName: string;
    email: string;
    createdAt: Date;
  }> = [];

  for (let i = 0; i < FREE_SELLERS.length; i++) {
    const item = FREE_SELLERS[i];
    const createdAt = new Date(`2026-12-04T${String(8 + Math.floor(i / 2)).padStart(2, "0")}:${String(15 + (i % 2) * 25).padStart(2, "0")}:00+07:00`);
    const approvedAt = new Date(createdAt.getTime() + 10 * 60_000);
    const bankName = BANK_NAMES[(i + 2) % BANK_NAMES.length];
    const phone = `09${String(30000000 + i * 246813).slice(0, 8)}`;

    const user = await prisma.user.create({
      data: {
        email: item.email,
        password: passwordHash,
        name: item.shopName,
        phone,
        address: SHOP_PICKUP_ADDRESSES[(i + 3) % SHOP_PICKUP_ADDRESSES.length],
        role: "SELLER",
        isVerified: true,
        isBanned: false,
        reputation: 88 + (i % 10),
        createdAt,
        updatedAt: approvedAt,
      },
    });

    const profile = await prisma.sellerProfile.create({
      data: {
        userId: user.id,
        shopName: item.shopName,
        idCardFrontUrl: "https://images.unsplash.com/photo-1544441893-675973e31985?auto=format&fit=crop&w=900&q=80",
        idCardBackUrl: "https://images.unsplash.com/photo-1548883354-7622d03aca27?auto=format&fit=crop&w=900&q=80",
        bankAccountName: item.shopName.toUpperCase(),
        bankAccountNumber: `19038${String(20000 + i * 417)}`,
        bankName,
        pickupAddress: SHOP_PICKUP_ADDRESSES[(i + 3) % SHOP_PICKUP_ADDRESSES.length],
        status: "APPROVED",
        subscriptionPlan: "FREE",
        subscriptionExpiresAt: null,
        reviewedBy: primaryAdmin.id,
        reviewedAt: approvedAt,
        createdAt,
        updatedAt: approvedAt,
      },
    });

    await prisma.sellerStatusHistory.create({
      data: {
        sellerProfileId: profile.id,
        fromStatus: "PENDING",
        toStatus: "APPROVED",
        actorId: primaryAdmin.id,
        reason: "Đã duyệt hồ sơ cửa hàng gói Free",
        createdAt: approvedAt,
      },
    });

    freeSellerRecords.push({
      userId: user.id,
      profileId: profile.id,
      shopName: item.shopName,
      email: item.email,
      createdAt,
    });
  }

  const allSellers = [
    ...premiumSellerRecords.map((s) => ({ ...s, isPremium: true })),
    ...freeSellerRecords.map((s) => ({ ...s, isPremium: false })),
  ];

  console.log("=== [Bước 3] Tạo 50 Buyer (user01@rewore.vn .. user50@rewore.vn) ===");
  const buyers: Array<{ id: string; email: string; name: string; createdAt: Date }> = [];
  for (let i = 1; i <= 50; i++) {
    const num = String(i).padStart(2, "0");
    const lastName = VIETNAMESE_LAST_NAMES[(i - 1) % VIETNAMESE_LAST_NAMES.length];
    const midName = VIETNAMESE_MIDDLE_NAMES[Math.floor((i - 1) / 5) % VIETNAMESE_MIDDLE_NAMES.length];
    const firstName = VIETNAMESE_FIRST_NAMES[(i - 1) % VIETNAMESE_FIRST_NAMES.length];
    const fullName = `${lastName} ${midName} ${firstName}`;
    const isDay5 = i > 32;
    const createdAt = isDay5
      ? new Date(`2026-12-05T${String(7 + Math.floor((i - 33) / 4)).padStart(2, "0")}:${String(10 + ((i * 7) % 45)).padStart(2, "0")}:00+07:00`)
      : new Date(`2026-12-04T${String(8 + Math.floor((i - 1) / 3)).padStart(2, "0")}:${String(10 + ((i * 9) % 45)).padStart(2, "0")}:00+07:00`);

    const buyer = await prisma.user.create({
      data: {
        email: `user${num}@rewore.vn`,
        password: passwordHash,
        name: fullName,
        phone: `098${String(1000000 + i * 7919).slice(0, 7)}`,
        address: SHIPPING_ADDRESSES[(i - 1) % SHIPPING_ADDRESSES.length],
        role: "BUYER",
        isVerified: true,
        isBanned: false,
        reputation: 80 + ((i * 7) % 21), // 80..100
        createdAt,
        updatedAt: createdAt,
      },
    });
    buyers.push({ id: buyer.id, email: buyer.email, name: buyer.name, createdAt });
  }

  console.log("=== [Bước 4] Tạo 76 Sản phẩm thường + 7 Phiên đấu giá (Tổng 83 sản phẩm, quantity = 1) ===");
  // 16 seller đầu tạo 3 sản phẩm thường, 14 seller còn lại tạo 2 sản phẩm thường => 16*3 + 14*2 = 76 sản phẩm thường
  const regularProducts: Array<{
    id: string;
    title: string;
    price: number;
    sellerId: string;
    sellerName: string;
    createdAt: Date;
  }> = [];

  let tplIdx = 0;
  for (let sIdx = 0; sIdx < allSellers.length; sIdx++) {
    const seller = allSellers[sIdx];
    const count = sIdx < 16 ? 3 : 2;
    const baseCreated = "purchasedAt" in seller ? seller.purchasedAt : seller.createdAt;
    for (let k = 0; k < count; k++) {
      const tpl = PRODUCT_TEMPLATES[tplIdx % PRODUCT_TEMPLATES.length];
      const variantStep = ((sIdx + k) % 5) * 20000;
      const price = Math.min(1500000, Math.max(150000, tpl.price + variantStep - 40000));
      const productCreatedAt = new Date(Math.min(now.getTime() - 30 * 60_000, baseCreated.getTime() + (k + 1) * 8 * 60_000));
      const prod = await prisma.product.create({
        data: {
          title: `${tpl.title} #${tplIdx + 1}`,
          description: `${tpl.description} Tuyển chọn tại ${seller.shopName}, kiểm tra kỹ tình trạng trước khi đăng bán.`,
          price,
          images: [tpl.image],
          category: tpl.category,
          condition: tpl.condition,
          status: "ACTIVE",
          quantity: 1,
          availabilityStatus: "available",
          brand: tpl.brand,
          size: tpl.size,
          color: tpl.color,
          tags: tpl.tags,
          sellerId: seller.userId,
          createdAt: productCreatedAt,
          updatedAt: productCreatedAt,
        },
      });
      regularProducts.push({
        id: prod.id,
        title: prod.title,
        price: prod.price,
        sellerId: seller.userId,
        sellerName: seller.shopName,
        createdAt: productCreatedAt,
      });
      tplIdx += 1;
    }
  }

  // Tạo 7 phiên đấu giá cho 7 cửa hàng Premium (mỗi cửa hàng 1 phiên sau thời điểm mua Premium)
  const endedAuctionOrders: Array<{
    auctionId: string;
    productId: string;
    productTitle: string;
    sellerId: string;
    sellerName: string;
    buyerId: string;
    buyerName: string;
    price: number;
    orderTime: Date;
  }> = [];

  for (let aIdx = 0; aIdx < AUCTION_CATALOG.length; aIdx++) {
    const spec = AUCTION_CATALOG[aIdx];
    const seller = premiumSellerRecords[spec.sellerIndex];
    const startTime = new Date(spec.startTime);
    if (startTime <= seller.purchasedAt) {
      throw new Error(`Auction startTime (${spec.startTime}) phải SAU giờ mua Premium (${seller.purchasedAt.toISOString()})`);
    }
    const endTime =
      spec.kind === "ENDED"
        ? new Date(spec.endTime)
        : new Date(now.getTime() + spec.hoursUntilEnd * 60 * 60 * 1000);

    const topBid = spec.bids[spec.bids.length - 1];
    const prod = await prisma.product.create({
      data: {
        title: spec.title,
        description: `Phiên đấu giá độc bản tại ${seller.shopName} (gói Seller Premium). Số lượng duy nhất 1 chiếc.`,
        price: topBid,
        images: [spec.image],
        category: spec.category,
        condition: spec.condition,
        status: spec.kind === "ENDED" ? "SOLD" : "AUCTION",
        quantity: 1,
        availabilityStatus: spec.kind === "ENDED" ? "sold" : "available",
        brand: spec.brand,
        size: spec.size,
        color: spec.color,
        tags: ["auction", spec.category.toLowerCase(), "unique"],
        sellerId: seller.userId,
        createdAt: new Date(startTime.getTime() - 15 * 60_000),
        updatedAt: startTime,
      },
    });

    let winnerId: string | null = null;
    const bidderIndices: number[] = [];
    for (let b = 0; b < spec.bids.length; b++) {
      bidderIndices.push((aIdx * 7 + b * 3) % buyers.length);
    }
    if (spec.kind === "ENDED") {
      winnerId = buyers[bidderIndices[bidderIndices.length - 1]].id;
    }

    const auction = await prisma.auction.create({
      data: {
        productId: prod.id,
        sellerId: seller.userId,
        startPrice: spec.startPrice,
        currentBid: topBid,
        minIncrement: 20000,
        startTime,
        endTime,
        status: spec.kind,
        winnerId,
        createdAt: startTime,
        updatedAt: spec.kind === "ENDED" ? endTime : now,
      },
    });

    for (let b = 0; b < spec.bids.length; b++) {
      const bidder = buyers[bidderIndices[b]];
      const bidTime = new Date(
        startTime.getTime() + Math.round(((Math.min(endTime.getTime(), now.getTime()) - startTime.getTime()) * (b + 1)) / (spec.bids.length + 1))
      );
      await prisma.bid.create({
        data: {
          auctionId: auction.id,
          bidderId: bidder.id,
          amount: spec.bids[b],
          isWinning: b === spec.bids.length - 1,
          createdAt: bidTime,
        },
      });
    }

    if (spec.kind === "ENDED" && winnerId) {
      const winnerBuyer = buyers[bidderIndices[bidderIndices.length - 1]];
      endedAuctionOrders.push({
        auctionId: auction.id,
        productId: prod.id,
        productTitle: prod.title,
        sellerId: seller.userId,
        sellerName: seller.shopName,
        buyerId: winnerId,
        buyerName: winnerBuyer.name,
        price: topBid,
        orderTime: new Date(endTime.getTime() + 10 * 60_000),
      });
    }
  }

  console.log("=== [Bước 5] Tạo 48 Đơn hàng (41 PAID, 4 PENDING/HOLD, 3 CANCELLED) & Hội thoại/Báo cáo ===");
  // Đảo đều thứ tự để không chỉ lấy của vài shop đầu
  const shuffledProducts = regularProducts
    .map((p, idx) => ({ p, sortKey: (idx * 11 + 5) % regularProducts.length }))
    .sort((a, b) => a.sortKey - b.sortKey)
    .map((x) => x.p);

  const paidRegularProducts = shuffledProducts.slice(0, 38); // 38 PAID regular + 3 PAID auction = 41 PAID (85.4%)
  const heldProducts = shuffledProducts.slice(38, 42); // 4 UNPAID/PENDING + ProductHold (8.3%)
  const cancelledProducts = shuffledProducts.slice(42, 45); // 3 CANCELLED (6.3%) -> product vẫn giữ available!
  // 31 sản phẩm thường còn lại (45..75) + 3 sản phẩm từ đơn hủy = 34 sản phẩm AVAILABLE chưa bán (> 25-30 yêu cầu!)

  let createdOrdersCount = 0;
  let paidOrdersCount = 0;
  let day5OrdersCount = 0;
  const sellerSalesMap = new Map<string, number>();

  const makeOrderTimestamp = (idx: number, totalCount: number, floorDate: Date) => {
    // Phân bổ ~14 đơn trong ngày 2026-12-05 (07:30..14:20 +07:00), phần còn lại ở 2026-12-04 (16:00..23:30 +07:00)
    const isDay5Slot = idx >= totalCount - 14;
    const candidate = isDay5Slot
      ? new Date(`2026-12-05T${String(7 + ((idx * 3) % 7)).padStart(2, "0")}:${String(10 + ((idx * 13) % 45)).padStart(2, "0")}:00+07:00`)
      : new Date(`2026-12-04T${String(16 + (idx % 7)).padStart(2, "0")}:${String(5 + ((idx * 11) % 50)).padStart(2, "0")}:00+07:00`);
    const safeMin = new Date(Math.max(candidate.getTime(), floorDate.getTime() + 5 * 60_000));
    const safeMax = new Date(Math.min(safeMin.getTime(), now.getTime() - 2 * 60_000));
    return safeMax;
  };

  // 5.1 Tạo 3 đơn từ 3 phiên đấu giá ENDED (đều ở ngày 05/12)
  for (let i = 0; i < endedAuctionOrders.length; i++) {
    const ao = endedAuctionOrders[i];
    const fee = Math.round(ao.price * 0.05);
    const payoutAmt = ao.price - fee;
    const isSettled = i === 0;
    const paidAt = ao.orderTime;
    const payoutPaidAt = isSettled ? new Date(paidAt.getTime() + 30 * 60_000) : null;

    const order = await prisma.order.create({
      data: {
        buyerId: ao.buyerId,
        sellerId: ao.sellerId,
        productId: ao.productId,
        auctionId: ao.auctionId,
        totalPrice: ao.price,
        shippingFee: 0,
        paymentStatus: "PAID",
        status: "COMPLETED",
        paymentCode: `RWAUC${String(i + 1).padStart(4, "0")}`,
        paymentMethod: "VIETQR",
        paidAmount: Math.round(ao.price),
        platformFeeRate: 5,
        platformFeeAmount: fee,
        sellerPayoutAmount: payoutAmt,
        payoutPaidAt,
        shippingAddress: `Người nhận: ${ao.buyerName}\nSĐT: 098765432${i}\nĐịa chỉ: ${SHIPPING_ADDRESSES[i % SHIPPING_ADDRESSES.length]}`,
        paidAt,
        shippedAt: new Date(paidAt.getTime() + 15 * 60_000),
        deliveredAt: new Date(paidAt.getTime() + 25 * 60_000),
        createdAt: paidAt,
        updatedAt: payoutPaidAt ?? paidAt,
      },
    });

    await prisma.paymentTransaction.create({
      data: {
        sepayId: `SEPAY_AUC_${i + 1}_${Date.now()}`,
        orderId: order.id,
        amount: Math.round(ao.price),
        content: `Thanh toan don dau gia ${order.paymentCode}`,
        code: order.paymentCode,
        referenceCode: `FT261205AUC${i + 1}`,
        gateway: "Vietcombank",
        transactionDate: paidAt,
        status: "MATCHED",
        rawPayload: { seeded: true, auctionId: ao.auctionId },
        createdAt: paidAt,
      },
    });

    const sellerProfile = await prisma.sellerProfile.findUnique({ where: { userId: ao.sellerId } });
    await prisma.payout.create({
      data: {
        orderId: order.id,
        sellerId: ao.sellerId,
        grossAmount: Math.round(ao.price),
        platformFee: fee,
        netAmount: payoutAmt,
        status: isSettled ? "PAID" : "PENDING",
        bankName: sellerProfile?.bankName || "Vietcombank",
        bankAccountNumber: sellerProfile?.bankAccountNumber || "1036093070",
        bankAccountHolder: sellerProfile?.bankAccountName || ao.sellerName,
        paidAt: payoutPaidAt,
        paidBy: isSettled ? primaryAdmin.id : null,
        createdAt: paidAt,
      },
    });

    sellerSalesMap.set(ao.sellerId, (sellerSalesMap.get(ao.sellerId) ?? 0) + 1);
    createdOrdersCount += 1;
    paidOrdersCount += 1;
    day5OrdersCount += 1;
  }

  // 5.2 Tạo 38 đơn hàng thường đã thanh toán (PAID / COMPLETED / DELIVERED / SHIPPED / CONFIRMED)
  const paidOrderIdsForChat: Array<{ orderId: string; buyerId: string; sellerId: string; productId: string; title: string; createdAt: Date }> = [];
  for (let i = 0; i < paidRegularProducts.length; i++) {
    const prod = paidRegularProducts[i];
    const buyer = buyers[(i * 3 + 2) % buyers.length];
    const orderTime = makeOrderTimestamp(i, paidRegularProducts.length, prod.createdAt);
    const fee = Math.round(prod.price * 0.05);
    const payoutAmt = prod.price - fee;
    const isSettled = i < 16; // 16 đơn đã chuyển seller, 22 đơn chờ đối soát
    const payoutPaidAt = isSettled ? new Date(Math.min(now.getTime(), orderTime.getTime() + 45 * 60_000)) : null;
    const orderStatusCycle = ["COMPLETED", "DELIVERED", "SHIPPED", "CONFIRMED"] as const;
    const status = isSettled ? "COMPLETED" : orderStatusCycle[i % orderStatusCycle.length];

    await prisma.product.update({
      where: { id: prod.id },
      data: { status: "SOLD", availabilityStatus: "sold" },
    });

    const order = await prisma.order.create({
      data: {
        buyerId: buyer.id,
        sellerId: prod.sellerId,
        productId: prod.id,
        totalPrice: prod.price,
        shippingFee: 0,
        paymentStatus: "PAID",
        status,
        paymentCode: `RWORD${String(i + 101)}`,
        paymentMethod: "VIETQR",
        paidAmount: Math.round(prod.price),
        platformFeeRate: 5,
        platformFeeAmount: fee,
        sellerPayoutAmount: payoutAmt,
        payoutPaidAt,
        shippingAddress: `Người nhận: ${buyer.name}\nSĐT: 098123${String(1000 + i)}\nĐịa chỉ: ${SHIPPING_ADDRESSES[i % SHIPPING_ADDRESSES.length]}`,
        paidAt: orderTime,
        shippedAt: status === "COMPLETED" || status === "DELIVERED" || status === "SHIPPED" ? new Date(orderTime.getTime() + 10 * 60_000) : null,
        deliveredAt: status === "COMPLETED" || status === "DELIVERED" ? new Date(orderTime.getTime() + 20 * 60_000) : null,
        createdAt: orderTime,
        updatedAt: payoutPaidAt ?? orderTime,
      },
    });

    await prisma.paymentTransaction.create({
      data: {
        sepayId: `SEPAY_ORD_${i + 1}_${Date.now()}`,
        orderId: order.id,
        amount: Math.round(prod.price),
        content: `Thanh toan don hang ${order.paymentCode}`,
        code: order.paymentCode,
        referenceCode: `FT261205ORD${i + 1}`,
        gateway: "Vietcombank",
        transactionDate: orderTime,
        status: "MATCHED",
        rawPayload: { seeded: true, orderId: order.id },
        createdAt: orderTime,
      },
    });

    const sellerProfile = await prisma.sellerProfile.findUnique({ where: { userId: prod.sellerId } });
    await prisma.payout.create({
      data: {
        orderId: order.id,
        sellerId: prod.sellerId,
        grossAmount: Math.round(prod.price),
        platformFee: fee,
        netAmount: payoutAmt,
        status: isSettled ? "PAID" : "PENDING",
        bankName: sellerProfile?.bankName || "Vietcombank",
        bankAccountNumber: sellerProfile?.bankAccountNumber || "1036093070",
        bankAccountHolder: sellerProfile?.bankAccountName || prod.sellerName,
        paidAt: payoutPaidAt,
        paidBy: isSettled ? primaryAdmin.id : null,
        createdAt: orderTime,
      },
    });

    if (i < 12) {
      paidOrderIdsForChat.push({
        orderId: order.id,
        buyerId: buyer.id,
        sellerId: prod.sellerId,
        productId: prod.id,
        title: prod.title,
        createdAt: orderTime,
      });
    }

    sellerSalesMap.set(prod.sellerId, (sellerSalesMap.get(prod.sellerId) ?? 0) + 1);
    createdOrdersCount += 1;
    paidOrdersCount += 1;
    if (orderTime >= new Date("2026-12-05T00:00:00+07:00")) {
      day5OrdersCount += 1;
    }
  }

  // 5.3 Tạo 4 đơn hàng đang xử lý / giữ hàng (UNPAID / PENDING + ProductHold)
  for (let i = 0; i < heldProducts.length; i++) {
    const prod = heldProducts[i];
    const buyer = buyers[(40 + i) % buyers.length];
    const fee = Math.round(prod.price * 0.05);
    const payoutAmt = prod.price - fee;
    const orderTime = new Date(now.getTime() - (20 + i * 15) * 60_000);

    await prisma.product.update({
      where: { id: prod.id },
      data: { status: "ACTIVE", availabilityStatus: "held" },
    });

    const order = await prisma.order.create({
      data: {
        buyerId: buyer.id,
        sellerId: prod.sellerId,
        productId: prod.id,
        totalPrice: prod.price,
        shippingFee: 0,
        paymentStatus: "UNPAID",
        status: "PENDING",
        paymentCode: `RWHLD${String(i + 201)}`,
        paymentMethod: "VIETQR",
        platformFeeRate: 5,
        platformFeeAmount: fee,
        sellerPayoutAmount: payoutAmt,
        shippingAddress: `Người nhận: ${buyer.name}\nSĐT: 097555110${i}\nĐịa chỉ: ${SHIPPING_ADDRESSES[i % SHIPPING_ADDRESSES.length]}`,
        createdAt: orderTime,
        updatedAt: orderTime,
      },
    });

    await prisma.productHold.create({
      data: {
        productId: prod.id,
        userId: buyer.id,
        status: "ACTIVE",
        expiresAt: new Date(now.getTime() + 4 * 60 * 60 * 1000),
        createdAt: orderTime,
      },
    });

    await prisma.cartItem.create({
      data: {
        userId: buyer.id,
        productId: prod.id,
        createdAt: orderTime,
      },
    });

    createdOrdersCount += 1;
    if (orderTime >= new Date("2026-12-05T00:00:00+07:00")) {
      day5OrdersCount += 1;
    }
    void order;
  }

  // 5.4 Tạo 3 đơn hủy (CANCELLED)
  for (let i = 0; i < cancelledProducts.length; i++) {
    const prod = cancelledProducts[i];
    const buyer = buyers[(25 + i) % buyers.length];
    const fee = Math.round(prod.price * 0.05);
    const payoutAmt = prod.price - fee;
    const orderTime = new Date(`2026-12-04T20:${15 + i * 10}:00+07:00`);

    await prisma.order.create({
      data: {
        buyerId: buyer.id,
        sellerId: prod.sellerId,
        productId: prod.id,
        totalPrice: prod.price,
        shippingFee: 0,
        paymentStatus: "UNPAID",
        status: "CANCELLED",
        cancelReason: "Người mua đổi ý trước khi chuyển khoản",
        paymentCode: `RWCAN${String(i + 301)}`,
        paymentMethod: "VIETQR",
        platformFeeRate: 5,
        platformFeeAmount: fee,
        sellerPayoutAmount: payoutAmt,
        shippingAddress: `Người nhận: ${buyer.name}\nSĐT: 096333220${i}\nĐịa chỉ: ${SHIPPING_ADDRESSES[i % SHIPPING_ADDRESSES.length]}`,
        createdAt: orderTime,
        updatedAt: new Date(orderTime.getTime() + 10 * 60_000),
      },
    });
    createdOrdersCount += 1;
  }

  // Cập nhật totalSales & totalBids chính xác cho các tài khoản
  for (const [sellerId, count] of sellerSalesMap.entries()) {
    await prisma.user.update({ where: { id: sellerId }, data: { totalSales: count } });
  }
  const bidCounts = await prisma.bid.groupBy({ by: ["bidderId"], _count: { _all: true } });
  for (const b of bidCounts) {
    await prisma.user.update({ where: { id: b.bidderId }, data: { totalBids: b._count._all } });
  }

  // Tạo hội thoại & tin nhắn giao dịch giữa Buyer và Seller
  for (let i = 0; i < paidOrderIdsForChat.length; i++) {
    const c = paidOrderIdsForChat[i];
    const conv = await prisma.conversation.create({
      data: {
        buyerId: c.buyerId,
        sellerId: c.sellerId,
        productId: c.productId,
        lastMessageAt: new Date(c.createdAt.getTime() + 5 * 60_000),
        buyerReadAt: new Date(c.createdAt.getTime() + 5 * 60_000),
        sellerReadAt: new Date(c.createdAt.getTime() + 5 * 60_000),
        createdAt: c.createdAt,
      },
    });

    await prisma.message.createMany({
      data: [
        {
          conversationId: conv.id,
          senderId: c.buyerId,
          body: `Shop ơi mẫu "${c.title}" còn sẵn và đúng số đo mô tả không ạ?`,
          createdAt: c.createdAt,
        },
        {
          conversationId: conv.id,
          senderId: c.sellerId,
          body: `Dạ sản phẩm vẫn còn mới đẹp đúng mô tả ạ, bạn đặt đơn xong shop đóng gói gửi ngay hôm nay nhé!`,
          createdAt: new Date(c.createdAt.getTime() + 5 * 60_000),
        },
      ],
    });
  }

  // Tạo 2 báo cáo (Report) mẫu: 1 OPEN, 1 RESOLVED
  const availableProductForReport = shuffledProducts[45];
  await prisma.report.create({
    data: {
      reporterId: buyers[0].id,
      targetType: "PRODUCT",
      targetId: availableProductForReport.id,
      reason: "Cần xác minh thêm ảnh tem mác sản phẩm trước khi giữ hàng.",
      status: "OPEN",
      createdAt: new Date("2026-12-05T11:20:00+07:00"),
    },
  });
  await prisma.report.create({
    data: {
      reporterId: buyers[5].id,
      targetType: "ORDER",
      targetId: paidOrderIdsForChat[0].orderId,
      reason: "Kiểm tra lại mã vận đơn giao hàng.",
      status: "RESOLVED",
      resolutionAction: "DISMISS",
      resolutionNote: "Shop đã cung cấp mã vận đơn và người mua xác nhận đã nhận hàng.",
      resolvedBy: primaryAdmin.id,
      resolvedAt: new Date("2026-12-05T12:30:00+07:00"),
      createdAt: new Date("2026-12-05T10:00:00+07:00"),
    },
  });

  // Tạo 4 Story 24h cho các shop Premium nổi bật
  for (let i = 0; i < 4; i++) {
    const seller = premiumSellerRecords[i];
    const prod = shuffledProducts[46 + i];
    await prisma.story.create({
      data: {
        authorId: seller.userId,
        storyType: "DROP_PROMO",
        caption: `Drop mới từ ${seller.shopName} — đồ 2hand tuyển chọn, mỗi món chỉ có 1 chiếc!`,
        sublabel: "2hand Curated",
        mediaUrl: PRODUCT_TEMPLATES[i % PRODUCT_TEMPLATES.length].image,
        productId: prod.id,
        ctaText: "Xem sản phẩm",
        ctaHref: `/products/${prod.id}`,
        expiresAt: new Date(now.getTime() + 20 * 60 * 60 * 1000),
        createdAt: new Date(now.getTime() - (i + 1) * 30 * 60_000),
      },
    });
  }

  // Tạo 10 Đánh giá dự án (6 Buyer + 4 Seller) gửi thẳng về Admin
  const sellerByShop = (name: string) =>
    sellerRecords.find((s) => s.shopName === name)?.userId ?? null;

  await prisma.platformFeedback.createMany({
    data: [
      {
        userId: buyerRecords[0]?.id ?? null,
        authorType: "BUYER",
        authorName: "Nguyễn Minh Thư",
        authorLabel: "Sinh viên · TP.HCM",
        rating: 5,
        comment:
          "Web dùng ok quá, ngồi ở nhà canh khui kiện bấm giữ hàng cái là chắc đơn, đỡ phải chạy ra shop chen chúc mà vẫn săn được đồ độc.",
        status: "FEATURED",
        isPinned: true,
        createdAt: new Date("2026-12-05T02:15:00+07:00"),
      },
      {
        userId: buyerRecords[1]?.id ?? null,
        authorType: "BUYER",
        authorName: "Trần Quốc Anh",
        authorLabel: "Quận 2, TP.HCM",
        rating: 5,
        comment:
          "Lướt mượt, nhìn phát biết món nào còn món nào có người giữ rồi. Đỡ cảnh nhắn 'chấm' trên IG xong đợi shop rep cả tiếng rồi báo hết.",
        status: "FEATURED",
        isPinned: true,
        createdAt: new Date("2026-12-05T03:05:00+07:00"),
      },
      {
        userId: buyerRecords[2]?.id ?? null,
        authorType: "BUYER",
        authorName: "Lê Khánh Huyền",
        authorLabel: "Khách mua 2hand",
        rating: 5,
        comment:
          "Hôm qua mới hốt được con áo khoác bên phòng đấu giá, giá nhảy công khai rõ ràng chứ không bị loạn comment như trong group FB.",
        status: "REVIEWED",
        isPinned: false,
        createdAt: new Date("2026-12-05T03:40:00+07:00"),
      },
      {
        userId: buyerRecords[3]?.id ?? null,
        authorType: "BUYER",
        authorName: "Phạm Hoàng Phúc",
        authorLabel: "Thủ Đức, TP.HCM",
        rating: 5,
        comment:
          "Bấm giữ hàng được khóa đơn 60 phút nên thong thả nhắn hỏi shop số đo rồi mới chuyển khoản, không sợ bị cướp đơn phút chót nữa.",
        status: "REVIEWED",
        isPinned: false,
        createdAt: new Date("2026-12-05T04:25:00+07:00"),
      },
      {
        userId: buyerRecords[4]?.id ?? null,
        authorType: "BUYER",
        authorName: "Võ Thanh Trúc",
        authorLabel: "Bình Thạnh, TP.HCM",
        rating: 5,
        comment:
          "Mấy shop trên này có duyệt hồ sơ với điểm uy tín rõ ràng nên ck trước cũng yên tâm. Nói chung web tiện, tối nằm lướt Story khui kiện cuốn phết.",
        status: "NEW",
        isPinned: false,
        createdAt: new Date("2026-12-05T06:10:00+07:00"),
      },
      {
        userId: buyerRecords[5]?.id ?? null,
        authorType: "BUYER",
        authorName: "Đặng Gia Hưng",
        authorLabel: "Sinh viên FPTU",
        rating: 4,
        comment:
          "Giao diện đơn giản dễ xài, đăng ký OTP lẹ. Mong sắp tới có thêm nhiều shop ở Sài Gòn lên đây để đỡ phải đi lùng từng page.",
        status: "NEW",
        isPinned: false,
        createdAt: new Date("2026-12-05T07:20:00+07:00"),
      },
      {
        userId: sellerByShop("3Bich Vintage"),
        authorType: "SELLER",
        authorName: "Chủ shop 3Bich Vintage",
        authorLabel: "Chủ shop 3Bich Vintage",
        shopName: "3Bich Vintage",
        rating: 5,
        comment:
          "Từ hồi đăng bên này đỡ hẳn cảnh tin nhắn nổ tung rồi bán trùng đơn cho hai khách. Hệ thống tự khóa số lượng 1, ai bấm giữ trước thì lấy, nhàn đầu cực.",
        status: "FEATURED",
        isPinned: true,
        createdAt: new Date("2026-12-05T02:50:00+07:00"),
      },
      {
        userId: sellerByShop("Cáo Vintage"),
        authorType: "SELLER",
        authorName: "Chủ shop Cáo Vintage",
        authorLabel: "Chủ shop Cáo Vintage",
        shopName: "Cáo Vintage",
        rating: 5,
        comment:
          "Ưng nhất vụ trừ điểm uy tín nếu giữ quá 60 phút không chốt. Khách bên mình toàn khách thiện chí, hạn chế hẳn mấy bạn giữ cho vui xong lặn mất tăm.",
        status: "FEATURED",
        isPinned: true,
        createdAt: new Date("2026-12-05T04:05:00+07:00"),
      },
      {
        userId: sellerByShop("Lọ Mọ Vintage"),
        authorType: "SELLER",
        authorName: "Chủ shop Lọ Mọ Vintage",
        authorLabel: "Chủ shop Lọ Mọ Vintage",
        shopName: "Lọ Mọ Vintage",
        rating: 5,
        comment:
          "Gói Premium 75k/tháng mà mở được đấu giá tự động, hết giờ hệ thống tự tạo đơn cho người thắng luôn, đỡ phải ngồi lọc tay từng comment.",
        status: "REVIEWED",
        isPinned: false,
        createdAt: new Date("2026-12-05T05:30:00+07:00"),
      },
      {
        userId: sellerByShop("Hẻm Vintage Store"),
        authorType: "SELLER",
        authorName: "Chủ shop Hẻm Vintage Store",
        authorLabel: "Chủ shop Hẻm Vintage Store",
        shopName: "Hẻm Vintage Store",
        rating: 5,
        comment:
          "Tiền hàng tách bạch rõ 95% của shop với 5% phí sàn nên cuối tuần đối soát lẹ lắm. Web dùng ổn áp, khách cũ bên IG qua đây đặt cũng khen dễ dùng.",
        status: "NEW",
        isPinned: false,
        createdAt: new Date("2026-12-05T08:00:00+07:00"),
      },
    ],
  });

  console.log("=== [Bước 6] Kiểm tra & Đối chiếu dữ liệu sau Seed ===");
  const [
    buyerCount,
    sellerCount,
    premiumSellerCount,
    freeSellerCount,
    adminCount,
    totalProductsCount,
    availableRegularCount,
    auctionCount,
    endedAuctionCount,
    liveAuctionCount,
    totalOrderCount,
    validPaidOrders,
    approvedSubs,
  ] = await Promise.all([
    prisma.user.count({ where: { role: "BUYER", isBanned: false } }),
    prisma.sellerProfile.count({ where: { status: "APPROVED", user: { isBanned: false } } }),
    prisma.sellerProfile.count({ where: { status: "APPROVED", subscriptionPlan: "PREMIUM" } }),
    prisma.sellerProfile.count({ where: { status: "APPROVED", subscriptionPlan: "FREE" } }),
    prisma.user.count({ where: { role: "ADMIN" } }),
    prisma.product.count(),
    prisma.product.count({ where: { status: "ACTIVE", availabilityStatus: "available" } }),
    prisma.auction.count(),
    prisma.auction.count({ where: { status: "ENDED" } }),
    prisma.auction.count({ where: { status: "LIVE" } }),
    prisma.order.count(),
    prisma.order.findMany({
      where: { paymentStatus: "PAID", status: { notIn: ["CANCELLED", "REFUNDED"] } },
      select: { totalPrice: true, platformFeeAmount: true, sellerPayoutAmount: true, payoutPaidAt: true },
    }),
    prisma.sellerSubscriptionRequest.findMany({
      where: { status: "APPROVED" },
      select: { amount: true, durationMonths: true },
    }),
  ]);

  const gmvSum = validPaidOrders.reduce((s, o) => s + o.totalPrice, 0);
  const feeSum = validPaidOrders.reduce((s, o) => s + (o.platformFeeAmount ?? 0), 0);
  const payoutSum = validPaidOrders.reduce((s, o) => s + (o.sellerPayoutAmount ?? 0), 0);
  const exactFivePercentOfGmv = Math.round(gmvSum * 0.05);
  const premiumRevenueSum = approvedSubs.reduce((s, x) => s + (x.amount ?? 0), 0);
  const totalPlatformRevenue = feeSum + premiumRevenueSum;

  console.log({
    buyerCount,
    sellerCount,
    premiumSellerCount,
    freeSellerCount,
    adminCount,
    totalProductsCount,
    availableRegularCount,
    auctionCount,
    endedAuctionCount,
    liveAuctionCount,
    totalOrderCount,
    paidOrdersCount,
    day5OrdersCount,
    gmvSum,
    feeSum,
    exactFivePercentOfGmv,
    payoutSum,
    feePlusPayoutEqualsGmv: feeSum + payoutSum === gmvSum,
    feeEqualsExact5Percent: feeSum === exactFivePercentOfGmv,
    premiumSubsCount: approvedSubs.length,
    premiumRevenueSum,
    totalPlatformRevenue,
  });

  if (
    buyerCount !== 50 ||
    sellerCount !== 30 ||
    premiumSellerCount !== 20 ||
    freeSellerCount !== 10 ||
    premiumRevenueSum !== 3150000 ||
    feeSum !== exactFivePercentOfGmv ||
    feeSum + payoutSum !== gmvSum
  ) {
    throw new Error("Kiểm tra đối chiếu sau seed phát hiện sai lệch số liệu!");
  }
  console.log("✅ TẤT CẢ SỐ LIỆU ĐÃ ĐỐI CHIẾU KHỚP TUYỆT ĐỐI!");
  void Prisma.DbNull;
  void createdOrdersCount;
}

main()
  .catch((err) => {
    console.error("SEED ERROR:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
