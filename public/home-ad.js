// One request per document, only when the reader reaches the public guide.
(() => {
  const slot = document.querySelector(".guide-ad");
  if (!slot || location.href !== "https://who-took-this.britad.com/" || !("IntersectionObserver" in window)) return;
  const unit = slot.querySelector("ins");
  const eligible = () => !location.hash && unit.clientWidth >= 300 && !document.querySelector("dialog[open]");
  slot.hidden = false;
  const observer = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting || !eligible()) return;
    observer.disconnect();
    const loader = document.createElement("script");
    loader.async = true;
    loader.crossOrigin = "anonymous";
    loader.src = "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=" + unit.dataset.adClient;
    loader.onerror = () => { slot.hidden = true; };
    loader.onload = () => {
      if (!eligible()) {
        slot.hidden = true;
        return;
      }
      (window.adsbygoogle ||= []).push({});
    };
    document.head.append(loader);
  }, { rootMargin: "120px 0px" });
  observer.observe(unit);
})();
