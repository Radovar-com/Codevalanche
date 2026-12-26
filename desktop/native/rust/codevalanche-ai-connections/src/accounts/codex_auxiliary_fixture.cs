using System;
using System.IO;

class CodexFixture
{
    static int Main(string[] args)
    {
        string home = Environment.GetEnvironmentVariable("CODEX_HOME");
        string protectedHome = Environment.GetEnvironmentVariable("FN2_FIXTURE_R3_PROTECTED_HOME");
        if (protectedHome != null && String.Equals(Path.GetFullPath(protectedHome), Path.GetFullPath(home), StringComparison.OrdinalIgnoreCase))
        {
            if (args.Length == 2 && args[0] == "login" && args[1] == "status")
            {
                Console.WriteLine(File.Exists(Path.Combine(home, "auth.json")) ? "Logged in using ChatGPT" : "Not logged in");
                return 0;
            }
            return 2;
        }
        string logs = Path.Combine(home, "log");
        Directory.CreateDirectory(logs);
        File.AppendAllText(Path.Combine(logs, "events"), String.Join(" ", args) + "\n");
        string auth = Path.Combine(home, "auth.json");
        if (args[0] == "logout")
        {
            File.Delete(auth);
        }
        else if (args.Length == 2 && args[1] == "status")
        {
            if (File.Exists(Path.Combine(home, "fixture-reconnect-required")))
            {
                Console.WriteLine("Not logged in");
                return 1;
            }
            Console.WriteLine(File.Exists(auth) ? "Logged in using ChatGPT" : "Not logged in");
            Console.WriteLine("fixture-home: " + home);
            Console.WriteLine("fixture-cwd: " + Directory.GetCurrentDirectory());
        }
        else
        {
            if (args.Length == 2 && args[1] == "--with-access-token")
                Console.ReadLine();
            string response = Environment.GetEnvironmentVariable("FN2_FIXTURE_LOGIN_RESPONSE");
            string witness = response == null ? null : response + ".before-login";
            if (witness != null && File.Exists(witness))
                File.AppendAllText(witness, home + "\t" + (File.Exists(auth) ? "present" : "absent") + "\n");
            if (response != null && !File.Exists(response))
                return 1;
            if (args.Length == 2 && args[1] == "--device-auth")
                Console.WriteLine("https://auth.openai.com/codex/device\nABCD-12345");
            File.WriteAllText(auth, response == null ? "fixture" : File.ReadAllText(response));
            if (response != null)
                File.AppendAllText(response + ".launches", home + "\n");
            Console.WriteLine("Logged in using ChatGPT");
        }
        return 0;
    }
}
