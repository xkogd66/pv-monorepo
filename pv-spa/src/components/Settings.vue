<template>
  <div class="max-w-4xl mx-auto px-6 py-10">
    <!-- Header -->
    <div class="mb-10 text-center">
      <h1
        class="text-3xl font-bold text-gray-900 dark:text-white flex items-center justify-center gap-3"
      >
        <i class="fas fa-cog text-emerald-500"></i> Settings
      </h1>
      <p class="text-gray-600 dark:text-gray-400 text-sm mt-2">
        Configure your PhotoVault application settings
      </p>
    </div>

    <!-- Card -->
    <div
      class="bg-white dark:bg-gray-900 rounded-xl shadow-lg overflow-hidden border border-gray-200 dark:border-gray-700"
    >
      <!-- Admin Password Reset -->
      <div class="px-8 py-10 border-b border-gray-200 dark:border-gray-700">
        <h2
          class="text-xl font-semibold text-gray-900 dark:text-white flex items-center gap-2 mb-8"
        >
          <i class="fas fa-user-shield text-indigo-500"></i> Admin: Reset User
          Password
        </h2>

        <!-- Custom Select Dropdown -->
        <div class="mb-6">
          <label
            for="selectedUser"
            class="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2"
          >
            Select User
          </label>
          <div class="relative">
            <div
              @click="toggleDropdown"
              :class="[
                'w-full px-3 py-2 pr-10 rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-800 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 transition duration-150 ease-in-out cursor-pointer',
                isLoadingUsers ? 'opacity-50 cursor-not-allowed' : '',
                isOpen ? 'ring-2 ring-emerald-500 border-emerald-500' : '',
              ]"
              tabindex="0"
              @keydown.enter="toggleDropdown"
              @keydown.space.prevent="toggleDropdown"
              @keydown.escape="isOpen = false"
            >
              <span v-if="selectedUser" class="block">
                {{ selectedUser.username }}
              </span>
              <span v-else class="block text-gray-500 dark:text-gray-400">
                -- Choose a user --
              </span>
            </div>

            <div
              class="pointer-events-none absolute inset-y-0 right-3 flex items-center text-gray-400 dark:text-gray-300"
            >
              <i
                :class="[
                  'fas transition-transform duration-200',
                  isOpen ? 'fa-chevron-up' : 'fa-chevron-down',
                  'text-xs',
                ]"
              ></i>
            </div>

            <div
              v-show="isOpen && !isLoadingUsers"
              class="absolute z-50 w-full mt-1 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-md shadow-lg max-h-60 overflow-auto"
              @click.stop
            >
            <!-- TODO : selectUser(null) does fuck all for selecting a user -->
              <div
                @click="selectUser(null)"
                class="px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 cursor-pointer text-gray-500 dark:text-gray-400"
              >
              </div>
              <div
                v-for="user in users"
                :key="user.id"
                @click="selectUser(user)"
                class="px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 cursor-pointer text-gray-800 dark:text-white"
              >
                {{ user.username }} - role:  <span class="font-semibold">{{ user.role }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- New Password -->
        <div class="mb-6">
          <label
            for="newPassword"
            class="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2"
          >
            New Password
          </label>
          <input
            id="newPassword"
            v-model="newPassword"
            type="password"
            placeholder="Enter new password"
            class="w-full px-4 py-3 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-800 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
        </div>

        <!-- Reset Button -->
        <button
          @click="resetUserPassword"
          class="inline-flex items-center gap-2 px-5 py-3 bg-emerald-600 text-white rounded-lg font-medium hover:bg-emerald-700 transition disabled:opacity-60"
          :disabled="!selectedUserId || !newPassword || isResettingPassword"
        >
          <i class="fas fa-key" v-if="!isResettingPassword"></i>
          <i class="fas fa-spinner fa-spin" v-else></i>
          Reset Password
        </button>

        <!-- Feedback Message -->
        <div
          v-if="passwordResetMessage"
          :class="[
            'mt-6 px-4 py-3 rounded-lg flex items-center gap-2 text-sm font-medium',
            passwordResetMessage.type === 'success'
              ? 'bg-green-100 text-green-800 border border-green-300'
              : 'bg-red-100 text-red-800 border border-red-300',
          ]"
        >
          <i :class="passwordResetMessage.icon"></i>
          {{ passwordResetMessage.text }}
        </div>
      </div>

      <!-- Device Tokens (Shortcuts) -->
      <div class="px-8 py-10 border-b border-gray-200 dark:border-gray-700">
        <h2
          class="text-xl font-semibold text-gray-900 dark:text-white flex items-center gap-2 mb-2"
        >
          <i class="fas fa-mobile-alt text-indigo-500"></i> Device Tokens
        </h2>
        <p class="text-xs text-gray-500 dark:text-gray-400 mb-6">
          Long-lived tokens for the "Upload to PV" iPhone / Mac Shortcut. They
          can only upload photos — they cannot browse albums or change anything.
          Revoke one here and it stops working immediately.
        </p>

        <!-- Create -->
        <div class="grid gap-4 sm:grid-cols-2 mb-6">
          <div>
            <label for="deviceLabel" class="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
              Device label
            </label>
            <input
              id="deviceLabel"
              v-model="deviceLabel"
              type="text"
              placeholder="e.g. Luca's iPhone"
              class="w-full px-4 py-3 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-800 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>
          <div>
            <label for="devicePassword" class="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
              Confirm your password
            </label>
            <input
              id="devicePassword"
              v-model="devicePassword"
              type="password"
              placeholder="Your current password"
              autocomplete="current-password"
              class="w-full px-4 py-3 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-800 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>
        </div>

        <button
          @click="createDeviceToken"
          class="inline-flex items-center gap-2 px-5 py-3 bg-indigo-600 text-white rounded-lg font-medium hover:bg-indigo-700 transition disabled:opacity-60"
          :disabled="!deviceLabel || !devicePassword || isCreatingDeviceToken"
        >
          <i class="fas fa-spinner fa-spin" v-if="isCreatingDeviceToken"></i>
          <i class="fas fa-plus" v-else></i>
          Create Token
        </button>

        <!-- Newly created token, shown exactly once -->
        <div
          v-if="newDeviceToken"
          class="mt-6 p-4 rounded-lg bg-amber-50 border border-amber-300"
        >
          <p class="text-sm font-semibold text-amber-900 mb-2">
            <i class="fas fa-exclamation-triangle mr-1"></i>
            Copy this token now — it is never shown again.
          </p>
          <div class="flex gap-2">
            <input
              :value="newDeviceToken"
              readonly
              class="flex-1 px-3 py-2 rounded-md border border-amber-300 bg-white text-xs font-mono text-gray-800"
              @focus="$event.target.select()"
            />
            <button
              @click="copyDeviceToken"
              class="px-4 py-2 rounded-md bg-amber-600 text-white text-sm font-medium hover:bg-amber-700"
            >
              <i class="fas fa-copy mr-1"></i>{{ deviceTokenCopied ? "Copied" : "Copy" }}
            </button>
          </div>
          <p class="mt-2 text-xs text-amber-800">
            Paste it into the Shortcut's <span class="font-mono">Authorization</span>
            header as <span class="font-mono">Bearer &lt;token&gt;</span>.
          </p>
        </div>

        <!-- Existing tokens -->
        <div class="mt-8">
          <div v-if="isLoadingDeviceTokens" class="text-sm text-gray-500">
            <i class="fas fa-spinner fa-spin mr-1"></i> Loading tokens…
          </div>
          <p v-else-if="deviceTokens.length === 0" class="text-sm text-gray-500">
            No device tokens yet.
          </p>
          <table v-else class="w-full text-sm">
            <thead>
              <tr class="text-left text-xs uppercase tracking-wide text-gray-500 border-b border-gray-200 dark:border-gray-700">
                <th class="py-2">Label</th>
                <th class="py-2">Created</th>
                <th class="py-2">Last used</th>
                <th class="py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="t in deviceTokens"
                :key="t.jti"
                class="border-b border-gray-100 dark:border-gray-800"
              >
                <td class="py-3 font-medium text-gray-800 dark:text-gray-200">{{ t.label }}</td>
                <td class="py-3 text-gray-500">{{ formatDeviceDate(t.created_at) }}</td>
                <td class="py-3 text-gray-500">
                  {{ t.last_used_at ? formatDeviceDate(t.last_used_at) : "never" }}
                </td>
                <td class="py-3 text-right">
                  <button
                    @click="revokeDeviceToken(t)"
                    class="inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-red-700 border border-red-200 hover:bg-red-50 text-xs font-medium"
                  >
                    <i class="fas fa-trash-alt"></i> Revoke
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Feedback -->
        <div
          v-if="deviceTokenMessage"
          :class="[
            'mt-6 px-4 py-3 rounded-lg flex items-center gap-2 text-sm font-medium',
            deviceTokenMessage.type === 'success'
              ? 'bg-green-100 text-green-800 border border-green-300'
              : 'bg-red-100 text-red-800 border border-red-300',
          ]"
        >
          <i :class="deviceTokenMessage.icon"></i>
          {{ deviceTokenMessage.text }}
        </div>
      </div>

      <!-- Client Preferences -->
      <div class="px-8 py-6 border-b border-gray-200 dark:border-gray-700">
        <h2 class="text-lg font-semibold text-gray-900 dark:text-white mb-4">
          <i class="fas fa-sliders-h text-indigo-500 mr-2"></i> Client Preferences
        </h2>

        <div class="flex items-center justify-between">
          <div>
            <div class="text-sm font-medium text-gray-800 dark:text-gray-200">Monitor bulk uploads</div>
            <div class="text-xs text-gray-500">When enabled, the Monitor page will poll Temporal bulk uploads and show live progress there.</div>
          </div>
          <div>
            <label class="inline-flex items-center">
              <input type="checkbox" class="form-checkbox h-5 w-5" v-model="monitorBulk" />
            </label>
          </div>
        </div>
      </div>

      <!-- Actions -->
      <div class="px-8 py-6 bg-gray-50 dark:bg-gray-800 flex flex-wrap gap-4">
        <button
          @click="saveSettings"
          class="inline-flex items-center gap-2 px-5 py-3 bg-emerald-600 text-white rounded-lg font-medium hover:bg-emerald-700 transition disabled:opacity-60"
          :disabled="isSaving || !hasChanges"
        >
          <i class="fas fa-save" v-if="!isSaving"></i>
          <i class="fas fa-spinner fa-spin" v-else></i>
          Save Settings
        </button>

        <button
          @click="resetToDefaults"
          class="inline-flex items-center gap-2 px-5 py-3 bg-gray-100 text-gray-800 rounded-lg font-medium hover:bg-gray-200 border border-gray-300 transition disabled:opacity-60"
          :disabled="isSaving"
        >
          <i class="fas fa-undo"></i>
          Reset to Defaults
        </button>

        <button
          @click="reloadApplication"
          class="inline-flex items-center gap-2 px-5 py-3 bg-emerald-500 text-white rounded-lg font-medium hover:bg-emerald-600 transition"
          v-if="requiresReload"
        >
          <i class="fas fa-refresh"></i>
          Reload Application
        </button>
      </div>
    </div>

    <!-- Global Message -->
    <div
      v-if="message"
      :class="[
        'mt-8 px-5 py-4 rounded-lg flex items-center gap-2 text-sm font-medium',
        message.type === 'success'
          ? 'bg-green-100 text-green-800 border border-green-300'
          : 'bg-red-100 text-red-800 border border-red-300',
      ]"
    >
      <i :class="message.icon"></i>
      {{ message.text }}
    </div>
  </div>
</template>


<script setup>
import { ref, computed, onMounted, reactive } from "vue";
import authService from "../services/auth.js";
import configService from "../services/config.js";
import userSettings from "../services/userSettings.js";
import { useUserSettings } from "../composables/useUserSettings";
import apiService from "../services/api.js";


// --- Device tokens (Shortcuts) ---------------------------------------------
const deviceLabel = ref("");
const devicePassword = ref("");
const newDeviceToken = ref("");
const deviceTokenCopied = ref(false);
const deviceTokens = ref([]);
const isLoadingDeviceTokens = ref(false);
const isCreatingDeviceToken = ref(false);
const deviceTokenMessage = ref(null);

const formatDeviceDate = (value) => {
  if (!value) return "-";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString();
};

const loadDeviceTokens = async () => {
  isLoadingDeviceTokens.value = true;
  try {
    const res = await apiService.listDeviceTokens();
    deviceTokens.value = res?.data?.tokens || [];
  } catch (err) {
    deviceTokenMessage.value = {
      type: "error",
      icon: "fas fa-exclamation-circle",
      text: err.message || "Could not load device tokens",
    };
  } finally {
    isLoadingDeviceTokens.value = false;
  }
};

const createDeviceToken = async () => {
  isCreatingDeviceToken.value = true;
  deviceTokenMessage.value = null;
  try {
    const res = await apiService.createDeviceToken(
      deviceLabel.value.trim(),
      devicePassword.value
    );
    // The plaintext token comes back exactly once — keep it on screen until the
    // admin navigates away, and clear the password field immediately.
    newDeviceToken.value = res?.data?.token || "";
    deviceTokenCopied.value = false;
    devicePassword.value = "";
    deviceTokenMessage.value = {
      type: "success",
      icon: "fas fa-check-circle",
      text: `Token created for "${res?.data?.label}". Copy it into your Shortcut now.`,
    };
    await loadDeviceTokens();
  } catch (err) {
    deviceTokenMessage.value = {
      type: "error",
      icon: "fas fa-exclamation-circle",
      text: err.message || "Could not create device token",
    };
  } finally {
    isCreatingDeviceToken.value = false;
  }
};

const copyDeviceToken = async () => {
  try {
    await navigator.clipboard.writeText(newDeviceToken.value);
    deviceTokenCopied.value = true;
  } catch {
    deviceTokenMessage.value = {
      type: "error",
      icon: "fas fa-exclamation-circle",
      text: "Clipboard blocked — select the token and copy it manually.",
    };
  }
};

const revokeDeviceToken = async (token) => {
  const ok = window.confirm(
    `Revoke "${token.label}"? Any Shortcut using it will start failing immediately.`
  );
  if (!ok) return;
  try {
    await apiService.revokeDeviceToken(token.jti);
    deviceTokenMessage.value = {
      type: "success",
      icon: "fas fa-check-circle",
      text: `Revoked "${token.label}".`,
    };
    await loadDeviceTokens();
  } catch (err) {
    deviceTokenMessage.value = {
      type: "error",
      icon: "fas fa-exclamation-circle",
      text: err.message || "Could not revoke device token",
    };
  }
};


const originalConfig = ref({}); // Store original for comparison
const formData = reactive({
  apiUrl: "",
});
const validationErrors = reactive({});
const message = ref(null);
const isTestingConnection = ref(false);
const isSaving = ref(false);
const connectionTestResult = ref(null);
const requiresReload = ref(false);

// user settings controls (reactive wrapper)
const { settings, setMonitorBulkUploads } = useUserSettings();
const monitorBulk = computed({
  get: () => settings.monitorBulkUploads,
  set: (v) => setMonitorBulkUploads(v),
});

const loadUserSettings = () => {
  const s = userSettings.getAll();
  originalUserSettings.value = { ...s };
};

const users = ref([]);
const selectedUserId = ref("");
const newPassword = ref("");
const isLoadingUsers = ref(false);
const isResettingPassword = ref(false);
const passwordResetMessage = ref(null);
const isOpen = ref(false);
const originalUserSettings = ref({});

// Computed
const hasChanges = computed(() => {
  if (formData.apiUrl !== originalConfig.value.apiUrl) return true;
  if ((originalUserSettings.value.monitorBulkUploads ?? false) !== monitorBulk.value) return true;
  return false;
});

const selectedUser = computed(() => {
  return users.value.find(user => user.id === selectedUserId.value) || null;
});

// Methods
const toggleDropdown = async () => {
  if (isLoadingUsers.value) return;
  
  if (!isOpen.value) {
    // Opening dropdown - fetch users if we don't have any
    if (users.value.length === 0) {
      await fetchUsers();
    }
  }
  
  isOpen.value = !isOpen.value;
};

const selectUser = (user) => {
  selectedUserId.value = user ? user.id : '';
  isOpen.value = false;
};

const loadCurrentConfig = () => {
  const config = configService.getConfig();
  currentConfig.value = config;
  originalConfig.value = { ...config };
  formData.apiUrl = config.apiUrl;
};

const validateForm = () => {
  const errors = {};

  // Validate API URL
  if (!formData.apiUrl) {
    errors.apiUrl = "API URL is required";
  } else {
    try {
      new URL(formData.apiUrl);
    } catch (e) {
      errors.apiUrl = "Please enter a valid URL";
    }
  }

  Object.assign(validationErrors, errors);
  return Object.keys(errors).length === 0;
};

const testConnection = async () => {
  if (!validateForm()) return;

  isTestingConnection.value = true;
  connectionTestResult.value = null;

  try {
    const result = await configService.testApiConnection(formData.apiUrl);

    if (result.success) {
      connectionTestResult.value = {
        type: "success",
        icon: "fas fa-check-circle",
        message: "Connection successful!",
      };
    } else {
      connectionTestResult.value = {
        type: "error",
        icon: "fas fa-exclamation-circle",
        message: `Connection failed: ${result.error || "Unknown error"}`,
      };
    }
  } catch (error) {
    connectionTestResult.value = {
      type: "error",
      icon: "fas fa-exclamation-circle",
      message: `Test failed: ${error.message}`,
    };
  } finally {
    isTestingConnection.value = false;
  }
};

const saveSettings = async () => {
  if (!validateForm()) return;

  isSaving.value = true;
  message.value = null;

  try {
    const success = configService.saveConfig({
      apiUrl: formData.apiUrl,
    });

      // Persist user-level settings
      try {
        setMonitorBulkUploads(!!monitorBulk.value);
      } catch (e) {
        console.warn('Could not save user settings:', e.message || e);
      }

    if (success) {
      message.value = {
        type: "success",
        icon: "fas fa-check-circle",
        text: "Settings saved successfully!",
      };

      // Check if API URL changed (requires reload)
      if (formData.apiUrl !== originalConfig.value.apiUrl) {
        requiresReload.value = true;
      }

      loadCurrentConfig();
      // refresh stored originals
      loadUserSettings();
      // Clear message after 3 seconds
      setTimeout(() => {
        message.value = null;
      }, 3000);
    } else {
      throw new Error("Failed to save configuration");
    }
  } catch (error) {
    message.value = {
      type: "error",
      icon: "fas fa-exclamation-circle",
      text: `Failed to save settings: ${error.message}`,
    };
  } finally {
    isSaving.value = false;
  }
};

const resetToDefaults = () => {
  if (
    confirm(
      "Are you sure you want to reset all settings to defaults? This cannot be undone."
    )
  ) {
    configService.reset();
    loadCurrentConfig();

      // Save user settings (independent of runtime config)
      try {
        setMonitorBulkUploads(!!monitorBulk.value);
      } catch (e) {
        console.warn('Failed to persist user settings', e);
      }
    requiresReload.value = true;

    message.value = {
      type: "success",
      icon: "fas fa-check-circle",
      text: "Settings reset to defaults!",
    };

    setTimeout(() => {
      message.value = null;
    }, 3000);
  }
};

const fetchUsers = async () => {
  isLoadingUsers.value = true;
  passwordResetMessage.value = null;

  try {
    //TODO : refactor this endpoint URL after the change in the API 
    const response = await fetch(`${formData.apiUrl}/user`, {
      headers: { Authorization: `Bearer ${authService.getToken()}` },
    });

    console.log('Response status:', response.status);
    console.log('Response headers:', response.headers);

    const responseText = await response.text();
    const parsed = JSON.parse(responseText);
    console.log('Parsed Payload:', parsed.data); // This is the array of users

    if (response.ok && Array.isArray(parsed.data)) {
      users.value = parsed.data;
    } else {
      throw new Error(parsed.error || "Failed to fetch users");
    }
  } catch (error) {
    console.error('Fetch error:', error);
    passwordResetMessage.value = {
      type: "error",
      icon: "fas fa-exclamation-triangle",
      text: `Error fetching users: ${error.message}`,
    };
  } finally {
    isLoadingUsers.value = false;
  }
};


const resetUserPassword = async () => {
  if (!selectedUserId.value || !newPassword.value) return;
  isResettingPassword.value = true;
  passwordResetMessage.value = null;

  try {
    const response = await fetch(
      `${formData.apiUrl}/auth/users/${selectedUserId.value}/password`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${configService.getToken()}`,
        },
        body: JSON.stringify({ newPassword: newPassword.value }),
      }
    );

    const result = await response.json();
    if (!response.ok)
      throw new Error(result.error || "Failed to reset password");

    passwordResetMessage.value = {
      type: "success",
      icon: "fas fa-check-circle",
      text: `Password reset for user ID ${selectedUserId.value} successful`,
    };
    newPassword.value = "";
  } catch (error) {
    passwordResetMessage.value = {
      type: "error",
      icon: "fas fa-exclamation-circle",
      text: `Error: ${error.message}`,
    };
  } finally {
    isResettingPassword.value = false;
  }
};

const reloadApplication = () => {
  window.location.reload();
};

// Lifecycle
onMounted(() => {
  loadCurrentConfig();
  loadUserSettings();
  fetchUsers(); // Proactively fetch users when component loads
  loadDeviceTokens();
});
</script>