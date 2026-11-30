// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  devtools: { enabled: true },

  app: {
    head: {
      title: 'MICROPUE Tools',
      meta: [
        { name: 'description', content: 'Small, sharp tools for everyday work.' },
        { name: 'theme-color', content: '#ffffff', media: '(prefers-color-scheme: light)' },
        { name: 'theme-color', content: '#18181b', media: '(prefers-color-scheme: dark)' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover' },
      ],
      link: [
        { rel: 'icon', href: '/favicon.ico', sizes: 'any' },
        { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' }
      ]
    }
  },

  modules: ['@primevue/nuxt-module', '@nuxtjs/i18n'],

  i18n: {
    defaultLocale: 'en',
    strategy: 'prefix_except_default',
    // 不在首次访问时按浏览器语言跳转：/ 固定英文，选择结果改由 cookie 记住
    detectBrowserLanguage: false,
    locales: [
      { code: 'en', language: 'en-US', name: 'English', file: 'en.json' },
      { code: 'zh', language: 'zh-CN', name: '中文', file: 'zh.json' },
      { code: 'ja', language: 'ja-JP', name: '日本語', file: 'ja.json' },
      { code: 'ru', language: 'ru-RU', name: 'Русский', file: 'ru.json' }
    ]
  },

  css: ['primeicons/primeicons.css', '~/assets/css/main.scss', '~/assets/css/tools.scss'],

  runtimeConfig: {
    public: {
      siteUrl: process.env.NUXT_PUBLIC_SITE_URL || 'https://tools.micropue.com.cn'
    }
  },

  primevue: {
    options: { ripple: false },
    // 黑白主题：app/assets/themes/noir.ts
    importTheme: { from: '~/assets/themes/noir', as: 'NoirTheme' }
  },
  // 打包所有服务端依赖，产物自包含（CI 上传时不会因 node_modules 符号链接丢失而崩溃）
  nitro: {
    noExternals: true
  },

  // pdf-lib 由 PDF 工具按需加载；预打包可避免首次使用时触发 Vite 依赖重优化和页面刷新
  vite: {
    optimizeDeps: {
      include: ['pdf-lib']
    }
  },

  devServer:{
    port: 3501,
    host:"0.0.0.0"
  }
})
