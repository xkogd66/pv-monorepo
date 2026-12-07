<!-- force rebuilt to before load more meltdown 18/03/2026 -->
<template>
  <div id="app" class="min-h-screen font-sans bg-gray-50">


    <!-- Header (hidden in public view) -->
    <AppHeader
      v-if="!isPublicView"
      :currentView="currentView"
      :currentUser="currentUser"
      :isAuthenticated="isAuthenticated"
      @navigate="handleNavigation"
      @logout="handleLogout"
      @login="handleLoginTrigger"
      @register="handleRegisterTrigger"
      @search="handleSearch"
    />

    <!-- Main content -->
    <main class="px-2 sm:px-4 py-4 sm:py-6">
      <ShareUpload
        v-if="currentView === 'share'"
        :isAuthenticated="isAuthenticated"
        @login-needed="showLogin = true"
        @login-success="handleLoginSuccess"
        @uploaded="handleShareUploaded"
      />
      <Home v-else-if="currentView === 'home'" @navigate="handleNavigation" />
      <Albums
        v-else-if="currentView === 'albums'"
        @navigate="handleNavigation"
        @openAlbum="handleAlbumOpen"
      />
      <AlbumViewer
        v-else-if="
          currentView === 'album-detail' || currentView === 'public-album'
        "
        :albumName="selectedAlbumName"
        :isPublic="isPublicView"
        @back="handleBackToAlbums"
        @photoOpened="handlePhotoOpen"
      />
      <UserManagement
        v-else-if="currentView === 'users'"
        v-if="isAuthenticated"
      />
      <Settings v-else-if="currentView === 'settings'" v-if="isAuthenticated" />
      <BulkUploadJobs v-else-if="currentView === 'bulk-jobs'" v-if="isAuthenticated" />
    </main>

   

    <!-- Share Dialog -->
    <ShareDialog
      v-if="showShareDialog"
      :album-name="selectedAlbumName"
      :share-url="shareUrl"
      @close="showShareDialog = false"
    />

    <!-- Login/Register modals (hidden in public view) -->
    <Login
      v-if="showLogin && !isPublicView"
      @login-success="handleLoginSuccess"
      @close="handleLoginClose"
    />
    <Register
      v-if="showRegister && !isPublicView"
      @register-success="handleRegisterSuccess"
      @close="handleRegisterClose"
    />

    <!-- Search Results Modal -->
    <SearchResults
      :visible="showSearchResults"
      :search-query="currentSearchQuery"
      @close="closeSearchResults"
      @select-album="handleSearchAlbumSelect"
    />

    <!-- Toasts (global; any component can call useToast().showToast) -->
    <div class="fixed bottom-6 right-6 z-[60] flex flex-col gap-2 items-end" aria-live="polite">
      <div
        v-for="t in toasts"
        :key="t.id"
        class="max-w-xs w-full text-white px-4 py-2 rounded-lg shadow-lg"
        :class="{
          'bg-gray-900': t.type === 'info',
          'bg-emerald-600': t.type === 'success',
          'bg-red-600': t.type === 'error',
          'bg-amber-600': t.type === 'warning',
        }"
      >
        {{ t.message }}
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watchEffect } from "vue";
import AppHeader from "./components/AppHeader.vue";
import Home from "./components/Home.vue";
import Albums from "./components/Albums.vue";
import AlbumViewer from "./components/AlbumViewer.vue";
import ShareUpload from "./components/ShareUpload.vue";
import Login from "./components/Login.vue";
import UserManagement from "./components/UserManagement.vue";
import Settings from "./components/Settings.vue";
import BulkUploadJobs from "./components/BulkUploadJobs.vue";
import Register from "./components/Register.vue";
import ShareDialog from "./components/ShareDialog.vue";
import SearchResults from "./components/SearchResults.vue";
import { useToast } from "./composables/useToast";
import authService from "./services/auth.js";

const { toasts } = useToast();
import urlService from "./services/urlService.js";

// Reactive state
const currentView = ref("home");
const selectedAlbumName = ref("");
const showLogin = ref(false);
const showRegister = ref(false);
const showShareDialog = ref(false);
const showSearchResults = ref(false);
const currentSearchQuery = ref("");
const isAuthenticated = ref(false);
const currentUser = ref(null);
const userRole = computed(() => currentUser.value?.role || "guest");

// Computed share URL
const shareUrl = computed(() => {
  if (!selectedAlbumName.value) return "";
  return urlService.generateShareableUrl(selectedAlbumName.value);
});

// Computed public view flag
const isPublicView = computed(() => currentView.value === "public-album");

// Lifecycle
let urlCleanup = null;

onMounted(async () => {
  await authService.init();
  updateAuthState();

  // /share is a real path (not a hash route) so an iOS/macOS Shortcut can open
  // it directly. It must win over any hash state: the Shortcut may append
  // ?album=... with no hash at all.
  if (urlService.isShareRoute()) {
    currentView.value = "share";
    return;
  }

  const albumSlug = urlService.getCurrentAlbumFromUrl();
  const isPublic = window.location.hash.startsWith("#/public/");

  if (albumSlug) {
    selectedAlbumName.value = albumSlug;
    currentView.value = isPublic ? "public-album" : "album-detail";
  } else {
    currentView.value = isAuthenticated.value ? "albums" : "home";
  }

  urlCleanup = urlService.onUrlChange(handleUrlChange);
  window.addEventListener("storage", handleStorageChange);
});

onUnmounted(() => {
  window.removeEventListener("storage", handleStorageChange);
  if (urlCleanup) urlCleanup();
});

// URL change handler
const handleUrlChange = () => {
  if (urlService.isShareRoute()) {
    currentView.value = "share";
    return;
  }

  const albumSlug = urlService.getCurrentAlbumFromUrl();
  const isPublic = urlService.isPublicAlbumUrl();

  if (albumSlug) {
    selectedAlbumName.value = albumSlug;
    currentView.value = isPublic ? "public-album" : "album-detail";
  } else if (["album-detail", "public-album"].includes(currentView.value)) {
    selectedAlbumName.value = "";
    currentView.value = isAuthenticated.value ? "albums" : "home";
  }
};

// Auth state
const updateAuthState = () => {
  isAuthenticated.value = authService.isAuthenticated();
  currentUser.value = authService.getCurrentUser();
};

const handleStorageChange = (event) => {
  if (event.key === "hbvu_auth_token" && !event.newValue) {
    updateAuthState();
  }
};

// Navigation
const handleNavigation = (view) => {
  if (
    ["album-detail", "public-album"].includes(currentView.value) &&
    view !== "album-detail"
  ) {
    urlService.clearAlbumFromUrl();
  }
  currentView.value = view;
};

const handleAlbumOpen = (album) => {
  selectedAlbumName.value = album.name;
  currentView.value = "album-detail";
  urlService.setAlbumInUrl(album.name);
};

const handleBackToAlbums = () => {
  selectedAlbumName.value = "";
  currentView.value = "albums";
  urlService.clearAlbumFromUrl();
};

const handlePhotoOpen = (photo) => {
  // TODO: Show lightbox or photo viewer
};

// After a share-page upload: show the Monitor view and drop the /share path so
// a refresh does not land the user back on the (now pointless) upload form.
const handleShareUploaded = () => {
  window.history.pushState(null, "", "/");
  currentView.value = "bulk-jobs";
};

// Login/Register
const handleLoginTrigger = () => (showLogin.value = true);
const handleLoginClose = () => (showLogin.value = false);
const handleLoginSuccess = () => {
  showLogin.value = false;
  updateAuthState();
  currentView.value = "home";
};

const handleRegisterTrigger = () => (showRegister.value = true);
const handleRegisterClose = () => (showRegister.value = false);
const handleRegisterSuccess = () => {
  showRegister.value = false;
  showLogin.value = true;
};

const handleLogout = () => {
  authService.logout();
  updateAuthState();
  currentView.value = "home";
  if (["album-detail", "public-album"].includes(currentView.value)) {
    urlService.clearAlbumFromUrl();
  }
};

const handleSearch = (query) => {
  console.log('App: handleSearch called with query:', query)
  currentSearchQuery.value = query;
  showSearchResults.value = true;
};

const closeSearchResults = () => {
  console.log('App: Closing search results')
  showSearchResults.value = false;
  currentSearchQuery.value = "";
};

const handleSearchAlbumSelect = (album) => {
  // Navigate to the selected album
  selectedAlbumName.value = album.name;
  currentView.value = "album-detail";
  urlService.setAlbumInUrl(album.name);
  closeSearchResults();
};
</script>
