// Initial content written to data/data.json on first run.
// Edit your real trip data via the /admin UI — this is just to make the app
// usable out of the box.

export const SEED_DATA = {
  pois: [
    { id: 'poi_seed_01', name: 'Ichiran Ramen Shibuya', nameJa: '一蘭 渋谷店', category: 'dining', lat: 35.6595, lng: 139.7004, notes: 'Solo booths. Cash only. Order extra noodles (kaedama ¥210).', visited: false, order: 0 },
    { id: 'poi_seed_02', name: 'Senso-ji Temple', nameJa: '浅草寺', category: 'temple', lat: 35.7148, lng: 139.7967, notes: "Tokyo's oldest temple. Free entry. Nakamise shopping street leads up to it.", visited: false, order: 1 },
    { id: 'poi_seed_03', name: 'Shibuya Crossing', nameJa: '渋谷スクランブル交差点', category: 'activity', lat: 35.6595, lng: 139.7006, notes: 'Best viewed from Shibuya Sky or Starbucks 2F.', visited: false, order: 2 },
    { id: 'poi_seed_04', name: 'Don Quijote Akihabara', nameJa: 'ドン・キホーテ 秋葉原店', category: 'shopping', lat: 35.6983, lng: 139.7711, notes: 'Tax-free with passport. Open 24h.', visited: false, order: 3 },
    { id: 'poi_seed_05', name: 'Meiji Shrine', nameJa: '明治神宮', category: 'temple', lat: 35.6764, lng: 139.6993, notes: 'Forested walk. Write a wish on ema (wooden plaque ¥500).', visited: false, order: 4 },
    { id: 'poi_seed_06', name: 'Tokyo Skytree', nameJa: '東京スカイツリー', category: 'activity', lat: 35.7101, lng: 139.8107, notes: 'Book tickets online to skip the line.', visited: false, order: 5 },
    { id: 'poi_seed_07', name: 'Shinanoya Whisky', nameJa: '信濃屋', category: 'shopping', lat: 35.6532, lng: 139.6938, notes: 'Curated Japanese whisky selection. Staff speaks some English.', visited: false, order: 6 },
    { id: 'poi_seed_08', name: 'Tsukiji Outer Market', nameJa: '築地場外市場', category: 'dining', lat: 35.6654, lng: 139.7707, notes: 'Open ~5am–2pm. Cash preferred. Tamagoyaki and fresh sushi.', visited: false, order: 7 },
    { id: 'poi_seed_09', name: 'Akihabara Electric Town', nameJa: '秋葉原電気街', category: 'shopping', lat: 35.6984, lng: 139.7731, notes: 'Retro game shops on side streets. Super Potato is a must.', visited: false, order: 8 },
    { id: 'poi_seed_10', name: 'Shinjuku Golden Gai', nameJa: '新宿ゴールデン街', category: 'nightlife', lat: 35.6938, lng: 139.7036, notes: 'Tiny bars, many seat only 6-8 people. Cover charge ¥500-1000 typical.', visited: false, order: 9 },
  ],

  objectives: [
    { id: 'obj_seed_01', text: 'Get Suica card at airport', completed: true, order: 0 },
    { id: 'obj_seed_02', text: 'Visit Meiji Shrine', completed: false, order: 1 },
    { id: 'obj_seed_03', text: 'Try conveyor belt sushi', completed: false, order: 2 },
    { id: 'obj_seed_04', text: 'See Shibuya crossing at night', completed: false, order: 3 },
    { id: 'obj_seed_05', text: 'Buy whisky at Shinanoya', completed: false, order: 4 },
  ],

  notes: [
    {
      id: 'note_seed_01',
      title: 'Hotel Info',
      content: 'Hotel Gracery Shinjuku\nRoom 1407\nTel: 03-6833-2489\n\nNearest station:\nShinjuku (East Exit), 5 min walk\n\nCheck-out: 11:00 AM\nWiFi: GraceryGuest / pass: 1234',
      pinned: true,
      order: 0,
    },
    {
      id: 'note_seed_02',
      title: 'JR Pass Details',
      content: '7-day pass, activated Oct 12.\nValid through Oct 18 (last day).\nCovers all JR lines incl. Yamanote, Narita Express, most shinkansen (not Nozomi/Mizuho).\nShow at manned gate, not turnstile.',
      pinned: true,
      order: 1,
    },
    {
      id: 'note_seed_03',
      title: 'Emergency Phrases',
      content: 'Sumimasen — excuse me / sorry\nEigo wa hanasemasu ka? — do you speak English?\nToire wa doko desu ka? — where is the bathroom?\nIkura desu ka? — how much is it?\nKore o kudasai — this one please',
      pinned: false,
      order: 2,
    },
  ],

  settings: {
    homeCurrency: 'USD',
    tripCurrency: 'JPY',
    tripStartDate: '2026-10-12',
    tripEndDate: '2026-10-22',
    homeLat: 35.6894,
    homeLng: 139.6917,
    homeLabel: 'Hotel Gracery',
    enableBriefs: true,
  },
};

export const SEED_BRIEFS = {
  briefs: [],
  totals: { briefCount: 0, inputTokens: 0, outputTokens: 0, searches: 0 },
};
