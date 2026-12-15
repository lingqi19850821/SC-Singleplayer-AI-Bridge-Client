using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;

internal static class ScapiFirewall
{
    private const int Present = 0;
    private const int Missing = 10;
    private const int Cancelled = 11;
    private const int Invalid = 12;
    private const int Failed = 13;
    private const int ElevationTimeoutMs = 110000;
    private const int LockTimeoutMs = 4000;
    private const int PublicProfile = 4;
    private const int PrivateProfile = 2;
    private const int DomainProfile = 1;
    private const int Tcp = 6;
    private const int Inbound = 1;
    private const int Allow = 1;
    private const int AccessDenied = unchecked((int)0x80070005);
    private const int PolicyChangesAllowed = 0;
    private const string Group = "SCAPI Remote Host";
    private const string HelperName = "SCAPI-Firewall.exe";
    private const string NumberFormat = "D";
    private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;
    private static readonly StringComparison IgnoreCase = StringComparison.OrdinalIgnoreCase;

    // Preserve the Win32 COM vtable slots without exposing unrelated policy operations.
    [ComImport, Guid("98325047-C671-4174-8D81-DEFCD3F03186")]
    [InterfaceType(ComInterfaceType.InterfaceIsDual)]
    private interface IFirewallPolicy
    {
        void _VtblGap1_5();
        [return: MarshalAs(UnmanagedType.VariantBool)]
        bool GetBlockAllInboundTraffic(int profile);
        void _VtblGap2_5();
        IFirewallRules GetRules();
        void _VtblGap3_9();
        int GetModificationState();
    }

    [ComImport, Guid("9C4C6277-5027-441E-AFAE-CA1F542DA009")]
    [InterfaceType(ComInterfaceType.InterfaceIsDual)]
    private interface IFirewallRules
    {
        int GetCount();
        void Add(IFirewallRule rule);
        void _VtblGap1_2();
        IFirewallEnumerator GetEnumerator();
    }

    [ComImport, Guid("AF230D27-BABA-4E42-ACED-F524F22CFCE2")]
    [InterfaceType(ComInterfaceType.InterfaceIsDual)]
    private interface IFirewallRule
    {
    }

    [ComImport, Guid("00020404-0000-0000-C000-000000000046")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFirewallEnumerator
    {
        [PreserveSig]
        int Next(int count, [MarshalAs(UnmanagedType.Struct)] out object rule, out int fetched);
    }

    // The Network List Manager's adapter GUID is a COM record and needs typed marshaling.
    [ComImport, Guid("DCB00005-570F-4A9B-8D69-199FDBA5723B")]
    [InterfaceType(ComInterfaceType.InterfaceIsDual)]
    private interface INetworkConnection
    {
        [return: MarshalAs(UnmanagedType.IDispatch)]
        object GetNetwork();
        [return: MarshalAs(UnmanagedType.VariantBool)]
        bool GetIsConnectedToInternet();
        [return: MarshalAs(UnmanagedType.VariantBool)]
        bool GetIsConnected();
        int GetConnectivity();
        Guid GetConnectionId();
        Guid GetAdapterId();
    }

    private sealed class Target
    {
        internal readonly string Helper;
        internal readonly string Program;
        internal readonly IPAddress Host;
        internal readonly string Port;
        internal readonly IPAddress Peer;
        internal readonly int Profile;
        internal readonly IPAddress Mask;
        internal readonly Guid Adapter;
        internal readonly HashSet<IPAddress> LocalAddresses;

        internal Target(string helper, string program, IPAddress host, string port, IPAddress peer,
                        int profile, IPAddress mask, Guid adapter, HashSet<IPAddress> localAddresses)
        {
            Helper = helper;
            Program = program;
            Host = host;
            Port = port;
            Peer = peer;
            Profile = profile;
            Mask = mask;
            Adapter = adapter;
            LocalAddresses = localAddresses;
        }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length < 3)
                return Invalid;
            string mode = args[0];
            if (!(mode == "check" && (args.Length == 3 || args.Length == 4)) &&
                !(mode == "request" && args.Length == 4) &&
                !(mode == "apply" && args.Length == 8))
                return Invalid;

            Target target = ResolveTarget(args);
            if (target == null)
                return Invalid;
            if (mode == "apply")
                return Apply(target, args);

            int result;
            try
            {
                var policy = (IFirewallPolicy)CreateCom("HNetCfg.FwPolicy2");
                result = FindRule(ReadRules(policy.GetRules()), target);
                if (result == Present && !PolicyAllowsRule(policy, target.Profile))
                    result = Failed;
            }
            catch (Exception error)
            {
                var comError = error as COMException;
                if (mode != "request" || !(error is UnauthorizedAccessException ||
                    (comError != null && comError.ErrorCode == AccessDenied)))
                    throw;

                // An explicit request can recheck under UAC if the read was denied here.
                return RequestElevation(target);
            }
            return mode == "request" && result == Missing ? RequestElevation(target) : result;
        }
        catch (Win32Exception error)
        {
            return error.NativeErrorCode == 1223 ? Cancelled : Failed;
        }
        catch (Exception)
        {
            return Failed;
        }
    }

    private static object CreateCom(string progId)
    {
        return Activator.CreateInstance(Type.GetTypeFromProgID(progId, true));
    }

    private static bool PolicyAllowsRule(IFirewallPolicy policy, int profile)
    {
        return policy.GetModificationState() == PolicyChangesAllowed && !policy.GetBlockAllInboundTraffic(profile);
    }

    private static IEnumerable ReadRules(IFirewallRules rules)
    {
        // Prove rule-store read access before enumeration so permission errors keep their HRESULT.
        if (rules.GetCount() == 0)
            yield break;
        IFirewallEnumerator enumerator = rules.GetEnumerator();
        while (true)
        {
            object rule;
            int fetched;
            int status = enumerator.Next(1, out rule, out fetched);
            Marshal.ThrowExceptionForHR(status);
            if (fetched == 0)
                yield break;
            yield return rule;
        }
    }

    private static Target ResolveTarget(string[] args)
    {
        IPAddress host = ParsePrivateIPv4(args[1]);
        IPAddress peer = args.Length > 3 ? ParsePrivateIPv4(args[3]) : null;
        int port;
        if (host == null || (args.Length > 3 && peer == null) ||
            !int.TryParse(args[2], NumberStyles.None, Invariant, out port) ||
            port < 1024 || port > 65535 || port.ToString(NumberFormat, Invariant) != args[2])
            return null;

        string helper = Path.GetFullPath(Assembly.GetExecutingAssembly().Location);
        string program = BundledNode(helper);
        if (program == null)
            return null;

        Guid adapterId = Guid.Empty;
        IPAddress mask = null;
        var localAddresses = new HashSet<IPAddress>();
        foreach (NetworkInterface adapter in NetworkInterface.GetAllNetworkInterfaces())
        {
            foreach (UnicastIPAddressInformation entry in adapter.GetIPProperties().UnicastAddresses)
            {
                localAddresses.Add(entry.Address);
                if (!entry.Address.Equals(host) || adapter.OperationalStatus != OperationalStatus.Up)
                    continue;
                if (adapterId != Guid.Empty || !Guid.TryParse(adapter.Id, out adapterId) ||
                    entry.DuplicateAddressDetectionState != DuplicateAddressDetectionState.Preferred)
                    return null;
                mask = entry.IPv4Mask;
            }
        }
        if (adapterId == Guid.Empty || mask == null || IsSubnetEndpoint(host, host, mask) ||
            (peer != null && (localAddresses.Contains(peer) || IsSubnetEndpoint(peer, host, mask))))
            return null;

        int profile = ResolveProfile(adapterId);
        return profile == 0 ? null :
            new Target(helper, program, host, args[2], peer, profile, mask, adapterId, localAddresses);
    }

    private static string BundledNode(string helper)
    {
        if (Path.GetPathRoot(helper).Length != 3 ||
            !string.Equals(Path.GetFileName(helper), HelperName, IgnoreCase))
            return null;
        var runtime = new FileInfo(helper).Directory;
        var internalDir = runtime.Parent;
        var bundle = internalDir == null ? null : internalDir.Parent;
        if (bundle == null || !string.Equals(runtime.Name, "runtime", IgnoreCase) ||
            !string.Equals(internalDir.Name, "_internal", IgnoreCase))
            return null;

        string program = Path.Combine(runtime.FullName, "node.exe");
        var nodeFile = new FileInfo(program);
        if (!nodeFile.Exists || (nodeFile.Attributes & FileAttributes.ReparsePoint) != 0 ||
            (new FileInfo(helper).Attributes & FileAttributes.ReparsePoint) != 0 ||
            !File.Exists(Path.Combine(bundle.FullName, "SCAPI-Host.exe")) ||
            !File.Exists(Path.Combine(internalDir.FullName, "host", "host.mjs")))
            return null;
        for (DirectoryInfo directory = runtime; directory != null; directory = directory.Parent)
        {
            if ((directory.Attributes & FileAttributes.ReparsePoint) != 0)
                return null;
        }
        return program;
    }

    private static IPAddress ParsePrivateIPv4(string text)
    {
        IPAddress address;
        if (text.Length < 7 || text.Length > 15 ||
            !IPAddress.TryParse(text, out address) || address.ToString() != text)
            return null;
        byte[] octets = address.GetAddressBytes();
        if (octets.Length != 4)
            return null;
        bool privateRange = octets[0] == 10 ||
                            (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31) ||
                            (octets[0] == 192 && octets[1] == 168);
        return privateRange ? address : null;
    }

    private static bool IsSubnetEndpoint(IPAddress address, IPAddress host, IPAddress mask)
    {
        uint value = BitConverter.ToUInt32(address.GetAddressBytes(), 0);
        uint local = BitConverter.ToUInt32(host.GetAddressBytes(), 0);
        uint bits = BitConverter.ToUInt32(mask.GetAddressBytes(), 0);
        uint hostBits = ~bits;
        // /31 point-to-point and /32 routes have no subnet network or broadcast endpoint.
        if (bits == 0 || (hostBits & (hostBits - 1)) == 0 || (value & bits) != (local & bits))
            return false;
        uint hostPart = value & hostBits;
        return hostPart == 0 || hostPart == hostBits;
    }

    private static int ResolveProfile(Guid adapter)
    {
        var manager = Activator.CreateInstance(Type.GetTypeFromCLSID(
            new Guid("DCB00C01-570F-4A9B-8D69-199FDBA5723B"), true));
        int result = 0;
        foreach (object entry in (IEnumerable)((dynamic)manager).GetNetworkConnections())
        {
            var connection = (INetworkConnection)entry;
            if (connection.GetAdapterId() != adapter || !connection.GetIsConnected())
                continue;
            int category = (int)((dynamic)connection.GetNetwork()).GetCategory();
            int profile;
            switch (category)
            {
                case 0: profile = PublicProfile; break;
                case 1: profile = PrivateProfile; break;
                case 2: profile = DomainProfile; break;
                default: return 0;
            }
            if (result != 0 && result != profile)
                return 0;
            result = profile;
        }
        return result;
    }

    private static string RulePrefix(Target target)
    {
        return Group + " TCP " + target.Host + ":" + target.Port + " from ";
    }

    private static string RuleName(Target target, IPAddress peer)
    {
        string identity = target.Program.ToUpperInvariant() + "\n" + target.Host + "\n" +
                          target.Port + "\n" + peer + "\n" + target.Profile.ToString(NumberFormat, Invariant);
        using (var sha = SHA256.Create())
        {
            byte[] digest = sha.ComputeHash(Encoding.UTF8.GetBytes(identity));
            return RulePrefix(target) + peer + " [" + BitConverter.ToString(digest).Replace("-", "") + "]";
        }
    }

    private static bool HasReservedName(string name, Target target)
    {
        string prefix = RulePrefix(target);
        if (name == null || !name.StartsWith(prefix, IgnoreCase))
            return false;
        int peerEnd = name.IndexOf(' ', prefix.Length);
        if (peerEnd < 0 || peerEnd - prefix.Length > 15)
            return false;
        IPAddress peer = ParsePrivateIPv4(name.Substring(prefix.Length, peerEnd - prefix.Length));
        return peer != null && (target.Peer == null || target.Peer.Equals(peer)) &&
               string.Equals(name, RuleName(target, peer), IgnoreCase);
    }

    private static IPAddress SingleRuleAddress(string value)
    {
        if (string.IsNullOrEmpty(value) || value.Length > 32)
            return null;
        string[] parts = value.Trim().Split('/');
        if (parts.Length > 2 || (parts.Length == 2 && parts[1] != "32" && parts[1] != "255.255.255.255"))
            return null;
        return ParsePrivateIPv4(parts[0]);
    }

    private static int FindRule(IEnumerable rules, Target target)
    {
        var reservedNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        bool found = false;
        foreach (dynamic rule in rules)
        {
            string name = (string)rule.Name;
            bool reserved = HasReservedName(name, target);
            bool match = MatchesRule(rule, target);
            if (reserved && (!reservedNames.Add(name) || !match ||
                    !string.Equals((string)rule.Grouping, Group, StringComparison.Ordinal) ||
                    !string.Equals(name, RuleName(target, SingleRuleAddress((string)rule.RemoteAddresses)), IgnoreCase)))
                return Invalid;
            found |= match;
        }
        return found ? Present : Missing;
    }

    private static bool MatchesRule(dynamic rule, Target target)
    {
        if (!string.Equals((string)rule.ApplicationName, target.Program, IgnoreCase) ||
            (int)rule.Profiles != target.Profile || (int)rule.Direction != Inbound ||
            (int)rule.Protocol != Tcp || (int)rule.Action != Allow || !(bool)rule.Enabled ||
            (string)rule.LocalPorts != target.Port ||
            !target.Host.Equals(SingleRuleAddress((string)rule.LocalAddresses)))
            return false;
        IPAddress remote = SingleRuleAddress((string)rule.RemoteAddresses);
        if (remote == null || target.LocalAddresses.Contains(remote) ||
            IsSubnetEndpoint(remote, target.Host, target.Mask) ||
            (target.Peer != null && !remote.Equals(target.Peer)))
            return false;
        string remotePorts = (string)rule.RemotePorts;
        return (string.IsNullOrEmpty(remotePorts) || remotePorts == "*") &&
               !(bool)rule.EdgeTraversal && (int)rule.EdgeTraversalOptions == 0 &&
               rule.Interfaces == null && (string)rule.InterfaceTypes == "All" &&
               string.IsNullOrEmpty((string)rule.ServiceName) &&
               string.IsNullOrEmpty((string)rule.LocalAppPackageId) &&
               string.IsNullOrEmpty((string)rule.LocalUserAuthorizedList) &&
               string.IsNullOrEmpty((string)rule.RemoteUserAuthorizedList) &&
               string.IsNullOrEmpty((string)rule.RemoteMachineAuthorizedList) &&
               (int)rule.SecureFlags == 0;
    }

    private static int RequestElevation(Target target)
    {
        long deadline = DateTime.UtcNow.AddMilliseconds(ElevationTimeoutMs).Ticks;
        var start = new ProcessStartInfo(target.Helper)
        {
            UseShellExecute = true,
            Verb = "runas",
            WorkingDirectory = Environment.SystemDirectory
        };
        using (Process current = Process.GetCurrentProcess())
        {
            start.Arguments = string.Join(" ", new[] {
                "apply", target.Host.ToString(), target.Port, target.Peer.ToString(),
                target.Profile.ToString(NumberFormat, Invariant), current.Id.ToString(NumberFormat, Invariant),
                current.StartTime.ToUniversalTime().Ticks.ToString(NumberFormat, Invariant),
                deadline.ToString(NumberFormat, Invariant)
            });
        }
        using (Process child = Process.Start(start))
        {
            long remaining = (deadline - DateTime.UtcNow.Ticks) / TimeSpan.TicksPerMillisecond;
            if (child == null || !child.WaitForExit((int)Math.Max(0, Math.Min(remaining, ElevationTimeoutMs))))
                return Failed;
            int status = child.ExitCode;
            return status == Present || status == Invalid ? status : Failed;
        }
    }

    private static bool RequestStillLive(string helper, int parentId, long parentStarted, long deadline)
    {
        long now = DateTime.UtcNow.Ticks;
        if (deadline <= now || deadline > now + ElevationTimeoutMs * TimeSpan.TicksPerMillisecond ||
            parentStarted >= now)
            return false;
        try
        {
            using (Process parent = Process.GetProcessById(parentId))
            {
                return !parent.HasExited && parent.StartTime.ToUniversalTime().Ticks == parentStarted &&
                       string.Equals(parent.MainModule.FileName, helper, IgnoreCase);
            }
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    private static int Apply(Target target, string[] args)
    {
        int parentId;
        long parentStarted;
        long deadline;
        if (args[4] != target.Profile.ToString(NumberFormat, Invariant) ||
            !int.TryParse(args[5], NumberStyles.None, Invariant, out parentId) ||
            !long.TryParse(args[6], NumberStyles.None, Invariant, out parentStarted) ||
            !long.TryParse(args[7], NumberStyles.None, Invariant, out deadline) ||
            !RequestStillLive(target.Helper, parentId, parentStarted, deadline))
            return Invalid;
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
        {
            if (!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
                return Failed;
        }

        // Serialize the read/add sequence across elevated helpers, including separate sessions.
        using (var gate = new Mutex(false, @"Global\SCAPI-Remote-Host-Firewall"))
        {
            try
            {
                if (!gate.WaitOne(LockTimeoutMs))
                    return Failed;
            }
            catch (AbandonedMutexException)
            {
                // Ownership transferred to this process. Inspect the current rules again.
            }
            try
            {
                return AddRule(target, args, parentId, parentStarted, deadline);
            }
            finally
            {
                gate.ReleaseMutex();
            }
        }
    }

    private static int AddRule(Target target, string[] args, int parentId, long parentStarted, long deadline)
    {
        var policy = (IFirewallPolicy)CreateCom("HNetCfg.FwPolicy2");
        int current = FindRule(ReadRules(policy.GetRules()), target);
        Target verified = ResolveTarget(args);
        if (verified == null || verified.Profile != target.Profile || verified.Adapter != target.Adapter ||
            !string.Equals(verified.Program, target.Program, IgnoreCase) ||
            !RequestStillLive(target.Helper, parentId, parentStarted, deadline))
            return Invalid;
        if (current == Invalid)
            return Invalid;
        if (!PolicyAllowsRule(policy, target.Profile))
            return Failed;
        if (current != Missing)
            return current;

        dynamic rule = CreateCom("HNetCfg.FwRule");
        rule.Name = RuleName(target, target.Peer);
        rule.Grouping = Group;
        rule.Description = "Allows the SCAPI Host bundled Node runtime to accept TCP from one configured peer.";
        rule.ApplicationName = target.Program;
        rule.Protocol = Tcp;
        rule.LocalPorts = target.Port;
        rule.LocalAddresses = target.Host.ToString();
        rule.RemoteAddresses = target.Peer.ToString();
        rule.Profiles = target.Profile;
        rule.Direction = Inbound;
        rule.Action = Allow;
        rule.EdgeTraversal = false;
        rule.Enabled = true;
        if (!RequestStillLive(target.Helper, parentId, parentStarted, deadline))
            return Invalid;
        policy.GetRules().Add((IFirewallRule)(object)rule);
        int saved = FindRule(ReadRules(policy.GetRules()), target);
        return saved == Missing || !PolicyAllowsRule(policy, target.Profile) ? Failed : saved;
    }
}
