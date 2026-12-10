// 所有地圖共用的底圖：VersaTiles Colorful（OpenStreetMap 資料，米白底、黃色道路；免金鑰，須標示來源）。
const STYLE = "https://tiles.versatiles.org/assets/styles/colorful/style.json";
const OSM = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> 貢獻者 · <a href="https://versatiles.org" target="_blank" rel="noopener">VersaTiles</a>';

/** 幫 Leaflet 地圖加底圖；瀏覽器沒有 WebGL 或套件沒載入，就退回 Esri 的圖片底圖。 */
export function addBase(map) {
  try {
    L.maplibreGL({ style: STYLE, attributionControl: false }).addTo(map);
    map.attributionControl.addAttribution(OSM);
  } catch {
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
      { attribution: "Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ, HERE, OpenStreetMap contributors", maxZoom: 19 }).addTo(map);
  }
}
