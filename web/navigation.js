const routeTitles = {
  home: "Seu espaço de xadrez",
  analysis: "Análise de posição",
  play: "Partidas e adversários",
  study: "Estudos e importação",
};

/**
 * Troca a página ativa e mantém o endereço do navegador sincronizado.
 * Os botões usam data-route para navegar sem recarregar o servidor.
 */
export function navigateTo(route, options = {}) {
  const nextRoute = Object.hasOwn(routeTitles, route) ? route : "home";
  const currentPage = document.querySelector(".route-page.active");
  const nextPage = document.querySelector('[data-page="' + nextRoute + '"]');

  if (!nextPage) return;

  if (currentPage !== nextPage) {
    currentPage?.classList.remove("active");
    nextPage.classList.remove("page-enter");
    void nextPage.offsetWidth;
    nextPage.classList.add("active", "page-enter");
  }

  document.querySelectorAll("[data-route]").forEach((item) => {
    item.classList.toggle(
      "active",
      item.dataset.route === nextRoute && item.classList.contains("nav-link"),
    );

    if (item.tagName === "BUTTON" && item.closest(".nav-links")) {
      item.setAttribute("aria-current", item.dataset.route === nextRoute ? "page" : "false");
    }
  });

  document.getElementById("topbarContext").textContent = routeTitles[nextRoute];
  document.body.dataset.page = nextRoute;

  if (options.history !== false && window.location.hash !== "#" + nextRoute) {
    window.history.pushState({ route: nextRoute }, "", "#" + nextRoute);
  }

  window.scrollTo({ top: 0, behavior: "smooth" });
}

/** Conecta a navegação lateral, os cartões da página inicial e o histórico. */
export function initNavigation() {
  document.querySelectorAll("[data-route]").forEach((item) => {
    item.addEventListener("click", (event) => {
      if (item.tagName === "A") event.preventDefault();
      navigateTo(item.dataset.route);
    });
  });

  window.addEventListener("popstate", () => {
    navigateTo(window.location.hash.slice(1), { history: false });
  });

  const initialRoute = window.location.hash.slice(1);
  navigateTo(Object.hasOwn(routeTitles, initialRoute) ? initialRoute : "home", { history: false });
}
