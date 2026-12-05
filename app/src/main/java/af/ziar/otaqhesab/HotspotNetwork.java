package af.ziar.otaqhesab;

import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.RouteInfo;
import android.os.Build;

import org.json.JSONObject;

import java.io.InputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.util.Arrays;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;

final class HotspotNetwork {
    private HotspotNetwork() {}

    static final class Room {
        final Network network;
        final String url;
        final String token;
        final String id;

        Room(Network network, String url, String token, String id) {
            this.network = network;
            this.url = url;
            this.token = token;
            this.id = id;
        }
    }

    // A tethering downlink has an AP-like interface name and is not one of
    // Android's connected client networks (cellular, Wi-Fi uplink, VPN, etc.).
    static String hostRoutes(ConnectivityManager connections) {
        try {
            Set<String> uplinks = new HashSet<>();
            for (Network network : connections.getAllNetworks()) {
                LinkProperties link = connections.getLinkProperties(network);
                if (link != null && link.getInterfaceName() != null) uplinks.add(link.getInterfaceName());
            }
            var routes = new ArrayList<String>();
            for (NetworkInterface adapter : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                String name = adapter.getName();
                if (!adapter.isUp() || adapter.isLoopback() || uplinks.contains(name)
                        || !name.matches("(?:wlan|swlan|ap|softap|wifiap|p2p)[0-9]+|(?:ap_br_|p2p-)[a-z0-9_-]+")) continue;
                for (InterfaceAddress link : adapter.getInterfaceAddresses()) {
                    if (privateIpv4(link.getAddress()) && link.getNetworkPrefixLength() >= 8
                            && link.getNetworkPrefixLength() <= 30) {
                        routes.add(link.getAddress().getHostAddress() + "/" + link.getNetworkPrefixLength());
                    }
                }
            }
            Collections.sort(routes);
            return android.text.TextUtils.join("\n", routes);
        } catch (Exception ignored) {
            return "";
        }
    }

    static Room findRoom(ConnectivityManager connections) {
        for (Network network : connections.getAllNetworks()) {
            NetworkCapabilities capabilities = connections.getNetworkCapabilities(network);
            if (capabilities == null || !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) continue;
            LinkProperties link = connections.getLinkProperties(network);
            if (link == null) continue;
            Set<InetAddress> gateways = new java.util.LinkedHashSet<>();
            for (RouteInfo route : link.getRoutes()) {
                if (route.isDefaultRoute() && privateIpv4(route.getGateway())) gateways.add(route.getGateway());
            }
            if (Build.VERSION.SDK_INT >= 31 && privateIpv4(link.getDhcpServerAddress())) {
                gateways.add(link.getDhcpServerAddress());
            }
            for (InetAddress gateway : gateways) {
                Room room = probe(network, "http://" + gateway.getHostAddress() + ":8787/");
                if (room != null) return room;
            }
            Room broadcast = findBroadcast(network, link);
            if (broadcast != null) return broadcast;
        }
        return null;
    }

    private static Room findBroadcast(Network network, LinkProperties link) {
        byte[] request = "otaq-hesab:find:1".getBytes(StandardCharsets.US_ASCII);
        byte[] expected = "otaq-hesab:room:1".getBytes(StandardCharsets.US_ASCII);
        try (DatagramSocket socket = new DatagramSocket()) {
            network.bindSocket(socket);
            socket.setBroadcast(true);
            socket.setSoTimeout(420);
            socket.send(new DatagramPacket(request, request.length, InetAddress.getByName("255.255.255.255"), 8788));
            for (LinkAddress local : link.getLinkAddresses()) {
                if (!privateIpv4(local.getAddress()) || local.getPrefixLength() < 8 || local.getPrefixLength() > 30) continue;
                byte[] address = local.getAddress().getAddress();
                for (int bit = local.getPrefixLength(); bit < 32; bit++) address[bit / 8] |= 1 << (7 - bit % 8);
                socket.send(new DatagramPacket(request, request.length, InetAddress.getByAddress(address), 8788));
            }
            byte[] bytes = new byte[expected.length + 1];
            DatagramPacket reply = new DatagramPacket(bytes, bytes.length);
            socket.receive(reply);
            if (Arrays.equals(expected, Arrays.copyOf(bytes, reply.getLength())) && privateIpv4(reply.getAddress())) {
                return probe(network, "http://" + reply.getAddress().getHostAddress() + ":8787/");
            }
        } catch (Exception ignored) {
            // Not every hotspot forwards local broadcasts. Gateway probing remains available.
        }
        return null;
    }

    private static Room probe(Network network, String origin) {
        HttpURLConnection request = null;
        try {
            request = (HttpURLConnection) network.openConnection(new URL(origin + "api/auto-join"), Proxy.NO_PROXY);
            request.setInstanceFollowRedirects(false);
            request.setConnectTimeout(460);
            request.setReadTimeout(650);
            request.setRequestProperty("X-Otaq-Client", "1");
            if (request.getResponseCode() != 200) return null;
            try (InputStream response = request.getInputStream()) {
                byte[] bytes = new byte[512];
                int size = 0;
                while (size < bytes.length) {
                    int count = response.read(bytes, size, bytes.length - size);
                    if (count == -1) {
                        JSONObject body = new JSONObject(new String(bytes, 0, size, StandardCharsets.UTF_8));
                        String token = body.optString("token");
                        String id = body.optString("room");
                        if (!"otaq-hotspot-1".equals(body.optString("protocol"))
                                || !token.matches("[A-Za-z0-9_-]{43}") || !id.matches("[a-f0-9]{32}")) return null;
                        return new Room(network, origin, token, id);
                    }
                    size += count;
                }
            }
        } catch (Exception ignored) {
            // The Wi-Fi gateway may not be an Otaq Hesab host yet.
        } finally {
            if (request != null) request.disconnect();
        }
        return null;
    }

    private static boolean privateIpv4(InetAddress address) {
        return address instanceof Inet4Address && address.isSiteLocalAddress();
    }
}
