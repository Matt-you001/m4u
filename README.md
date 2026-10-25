# Welcome to your Expo app 👋

This is an [Expo](https://expo.dev) project created with [`create-expo-app`](https://www.npmjs.com/package/create-expo-app).

## Get started

1. Install dependencies

   ```bash
   npm install
   ```

2. Start the app

   ```bash
   npx expo start
   ```

In the output, you'll find options to open the app in a

- [development build](https://docs.expo.dev/develop/development-builds/introduction/)
- [Android emulator](https://docs.expo.dev/workflow/android-studio-emulator/)
- [iOS simulator](https://docs.expo.dev/workflow/ios-simulator/)
- [Expo Go](https://expo.dev/go), a limited sandbox for trying out app development with Expo

You can start developing by editing the files inside the **app** directory. This project uses [file-based routing](https://docs.expo.dev/router/introduction).

## Get a fresh project

When you're ready, run:

```bash
npm run reset-project
```

This command will move the starter code to the **app-example** directory and create a blank **app** directory where you can start developing.

## Learn more

To learn more about developing your project with Expo, look at the following resources:

- [Expo documentation](https://docs.expo.dev/): Learn fundamentals, or go into advanced topics with our [guides](https://docs.expo.dev/guides).
- [Learn Expo tutorial](https://docs.expo.dev/tutorial/introduction/): Follow a step-by-step tutorial where you'll create a project that runs on Android, iOS, and the web.

## RevenueCat backend verification

Configure these private environment variables on the backend service:

```text
REVENUECAT_PROJECT_ID=proj...
REVENUECAT_SECRET_API_KEY=sk_...
```

Create the RevenueCat V2 secret key with the
`customer_information:customers:read` permission. Never place this secret key
in `app.json` or any client-side file.

## OpenAI backend models

Set these environment variables on the backend service. Premium uses the
stronger balanced model, while Basic and Free use the lower-cost model.

```text
OPENAI_PREMIUM_MODEL=gpt-5.6-terra
OPENAI_PREMIUM_FALLBACK_MODEL=gpt-5.6-luna
OPENAI_BASIC_MODEL=gpt-5.6-luna
OPENAI_BASIC_FALLBACK_MODEL=gpt-5.6-terra
OPENAI_FREE_MODEL=gpt-5.6-luna
OPENAI_FREE_FALLBACK_MODEL=gpt-5.6-terra
```

`OPENAI_IMAGE_MODEL` remains separate and defaults to `gpt-image-2`.

## Join the community

Join our community of developers creating universal apps.

- [Expo on GitHub](https://github.com/expo/expo): View our open source platform and contribute.
- [Discord community](https://chat.expo.dev): Chat with Expo users and ask questions.
